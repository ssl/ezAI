import type { Effort, ImageData, PermissionMode, SessionMessage } from '../../../../protocol/index.ts';
import { EFFORTS, PERMISSION_MODES } from '../../../../protocol/index.ts';
import { S } from '../../../../protocol/schema.ts';
import { ProtoErr } from '../../core/app.ts';
import { errText } from '../../lib/errors.ts';
import type { SessionStore } from '../../sessions/store.ts';
import { handoverSession, transferSession } from './account-move.ts';
import { decideApproval } from './approvals.ts';
import { requireKind } from './availability.ts';
import {
  emitUpdated,
  imageByRef,
  messagePage,
  mustGet,
  outputByRef,
  type SessionsCtx,
  sessionInfo,
  withImageRefs,
  withShortOutput,
} from './context.ts';
import { createSession, removeSession, sendMessage } from './lifecycle.ts';
import { ATTACHMENTS_SCHEMA, type IdP, IMAGES_SCHEMA, idProps, pid, refId } from './op-params.ts';
import { catchUpStream } from './turns.ts';
import type { CreateParams, MessageWindow, SessionsService } from './types.ts';
import { UPLOAD_LIMITS, type UploadParams } from './uploads.ts';

const PAGE_LIMIT = S.optInt({ minimum: 1, maximum: 10_000 });
const MESSAGE_ID = S.optStr({ minLength: 1, maxLength: 200 });
/** Larger images as a reference that `sessions.image` resolves, so a page of history stays small. */
type ImageRefsP = { imageRefs?: boolean; trim?: boolean };
const forClient = (p: ImageRefsP, id: string, messages: SessionMessage[]): SessionMessage[] => {
  const slim = p.trim ? withShortOutput(id, messages) : messages;
  return p.imageRefs ? withImageRefs(id, slim) : slim;
};

export function registerSessionOps(ctx: SessionsCtx, service: SessionsService): void {
  const { app, store, lives, procs, tasks } = ctx;

  app.op('sessions.list', { scope: 'sessions', handler: () => service.list() });
  app.op('sessions.get', {
    scope: 'sessions',
    params: S.obj({ ...idProps, limit: PAGE_LIMIT, from: MESSAGE_ID, imageRefs: S.optBool(), trim: S.optBool() }),
    handler: (p: IdP & MessageWindow & ImageRefsP, { client }) => {
      const detail = service.get(refId(p), { limit: p.limit, from: p.from });
      // the text of a message that is streaming is in no stored message yet: a client that came in late gets it here
      catchUpStream(ctx, refId(p), client);
      return { ...detail, messages: forClient(p, refId(p), detail.messages) };
    },
  });

  // older pages only: the reply of sessions.get already caught the client up on the stream
  app.op('sessions.messages', {
    scope: 'sessions',
    params: S.obj({ ...idProps, limit: PAGE_LIMIT, before: MESSAGE_ID, imageRefs: S.optBool(), trim: S.optBool() }),
    handler: (p: IdP & MessageWindow & ImageRefsP) => {
      const id = refId(p);
      mustGet(ctx, id);
      const page = messagePage(ctx, id, { limit: p.limit, before: p.before });
      return { ...page, messages: forClient(p, id, page.messages) };
    },
  });

  app.op('sessions.image', {
    scope: 'sessions',
    params: S.obj({ ref: S.str({ minLength: 1, maxLength: 300 }) }),
    handler: (p: { ref: string }) => imageByRef(ctx, p.ref),
  });

  app.op('sessions.output', {
    scope: 'sessions',
    params: S.obj({ ref: S.str({ minLength: 1, maxLength: 300 }) }),
    handler: (p: { ref: string }) => ({ content: outputByRef(ctx, p.ref) }),
  });

  app.op('sessions.create', {
    scope: 'sessions',
    params: S.obj({
      kind: S.str({ enum: ['code', 'chat'] }),
      profileId: pid,
      model: S.optStr({ maxLength: 200 }),
      cwd: S.optStr({ maxLength: 4096 }),
      permissionMode: S.optStr({ enum: PERMISSION_MODES }),
      prompt: S.str({ maxLength: 500_000 }),
      images: IMAGES_SCHEMA(),
      attachments: ATTACHMENTS_SCHEMA(),
      title: S.optStr({ maxLength: 200 }),
      background: S.optBool(),
      effort: S.optStr({ enum: EFFORTS }),
      browser: S.optBool(),
    }),
    audit: (p: CreateParams) => `create ${p.kind} session on ${p.profileId}`,
    handler: (p: CreateParams) => createSession(ctx, { ...p, parentId: null }),
  });

  app.op('sessions.send', {
    scope: 'sessions',
    params: S.obj({
      ...idProps,
      prompt: S.str({ maxLength: 500_000 }),
      images: IMAGES_SCHEMA(),
      attachments: ATTACHMENTS_SCHEMA(),
    }),
    audit: (p: IdP) => `send to session ${refId(p)}`,
    handler: async (p: IdP & { prompt: string; images?: ImageData[]; attachments?: string[] }) => {
      await sendMessage(ctx, refId(p), p.prompt, p.images, p.attachments);
      return {};
    },
  });

  // a file goes in chunks, so no frame grows past the limit of a connection
  app.op('sessions.upload', {
    scope: 'sessions',
    params: S.obj({
      id: S.optStr({ minLength: 1, maxLength: 64 }),
      name: S.optStr({ minLength: 1, maxLength: 1000 }),
      size: S.optInt({ minimum: 0 }),
      mediaType: S.optStr({ maxLength: 200 }),
      offset: S.optInt({ minimum: 0 }),
      data: S.str({ maxLength: Math.ceil(UPLOAD_LIMITS.chunk / 3) * 4 }),
    }),
    handler: (p: UploadParams) => ctx.uploads.upload(p),
  });

  app.op('sessions.interrupt', {
    scope: 'sessions',
    params: S.obj({ ...idProps }),
    handler: (p: IdP) => {
      const id = refId(p);
      mustGet(ctx, id);
      lives.get(id)?.ctl.abort();
      return {};
    },
  });

  app.op('sessions.stopTask', {
    scope: 'sessions',
    params: S.obj({ ...idProps, taskId: S.str({ minLength: 1, maxLength: 200 }) }),
    audit: (p: IdP & { taskId: string }) => `stop task ${p.taskId} in session ${refId(p)}`,
    handler: async (p: IdP & { taskId: string }) => {
      const id = refId(p);
      mustGet(ctx, id);
      const ctl = procs.get(id);
      if (!ctl) throw new ProtoErr('not_found', 'session has no running Claude Code process');
      const t = tasks.get(id)?.get(p.taskId);
      if (!t) throw new ProtoErr('not_found', `unknown task ${p.taskId}`);
      await ctl.stopTask(p.taskId);
      return {};
    },
  });

  app.op('sessions.close', {
    scope: 'sessions',
    params: S.obj({ ...idProps }),
    audit: (p: IdP) => `close process of session ${refId(p)}`,
    handler: (p: IdP) => {
      const id = refId(p);
      mustGet(ctx, id);
      lives.get(id)?.ctl.abort();
      procs.get(id)?.close();
      return {};
    },
  });

  app.op('sessions.approve', {
    scope: 'sessions',
    params: S.obj({
      ...idProps,
      aid: S.str({ minLength: 1, maxLength: 64 }),
      allow: S.bool(),
      remember: S.optStr({ enum: ['session'] }),
      updatedInput: S.optAny(),
    }),
    audit: (p: IdP & { allow: boolean }) => `${p.allow ? 'allow' : 'deny'} tool in session ${refId(p)}`,
    handler: (p: IdP & { aid: string; allow: boolean; remember?: 'session'; updatedInput?: Record<string, unknown> }) => {
      const { aid, allow, remember, updatedInput } = p;
      const id = refId(p);
      mustGet(ctx, id);
      decideApproval(ctx, id, aid, {
        allow,
        ...(remember ? { remember } : {}),
        ...(allow && updatedInput && typeof updatedInput === 'object' ? { updatedInput } : {}),
      });
      return {};
    },
  });

  app.op('sessions.update', {
    scope: 'sessions',
    params: S.obj({
      ...idProps,
      title: S.optStr({ minLength: 1, maxLength: 200 }),
      permissionMode: S.optStr({ enum: PERMISSION_MODES }),
      model: S.optStr({ minLength: 1, maxLength: 200 }),
      effort: S.optStr({ enum: EFFORTS }),
      browser: S.optBool(),
      computer: S.optBool(),
      archived: S.optBool(),
      hidden: S.optBool(),
      autoCompact: S.optBool(),
    }),
    handler: async (
      patch: IdP & {
        archived?: boolean;
        hidden?: boolean;
        title?: string;
        permissionMode?: PermissionMode;
        model?: string;
        effort?: Effort;
        browser?: boolean;
        computer?: boolean;
        autoCompact?: boolean;
      },
    ) => {
      const id = refId(patch);
      const cur = mustGet(ctx, id);
      if (patch.model !== undefined && patch.model !== cur.model) await requireKind(ctx.profiles, cur.profileId, cur.kind, patch.model);
      const p: Parameters<SessionStore['patch']>[1] = {};
      if (patch.title !== undefined) p.title = patch.title;
      if (patch.permissionMode !== undefined) p.permissionMode = patch.permissionMode;
      if (patch.model !== undefined) p.model = patch.model;
      if (patch.effort !== undefined) p.effort = patch.effort;
      if (patch.browser !== undefined) p.browser = patch.browser;
      if (patch.computer) {
        if (cur.kind !== 'code') throw new ProtoErr('bad_request', 'computer use needs a code session');
        if (!ctx.app.services.computer?.enabled()) throw new ProtoErr('forbidden', 'computer use is off in Settings');
      }
      if (patch.computer !== undefined) p.computer = patch.computer;
      if (patch.archived !== undefined) p.archived = patch.archived;
      if (patch.hidden !== undefined) p.hidden = patch.hidden;
      if (patch.autoCompact !== undefined) p.autoCompact = patch.autoCompact;
      store.patch(id, p);
      // Claude and Google switch during the running turn; ChatGPT only at the next message, which the session info reports
      // a Claude chat keeps its process too, and has only a model to switch
      if ((cur.kind === 'code' && (p.model || p.permissionMode)) || (cur.kind === 'chat' && p.model)) {
        const rt = ctx.runtimeFor(cur.kind, cur.profileId);
        rt.configure?.(id, { model: p.model, permissionMode: p.permissionMode }).catch((e) =>
          app.log.warn('live model/mode switch failed', { sid: id, error: errText(e) }),
        );
      }
      return emitUpdated(ctx, id) ?? sessionInfo(ctx, mustGet(ctx, id));
    },
  });

  app.op('sessions.delete', {
    scope: 'sessions',
    params: S.obj({ ...idProps }),
    audit: (p: IdP) => `delete session ${refId(p)}`,
    handler: async (p: IdP) => {
      await removeSession(ctx, refId(p));
      return {};
    },
  });

  app.op('sessions.transfer', {
    scope: 'sessions',
    params: S.obj({ ...idProps, toProfileId: pid, model: S.optStr({ maxLength: 200 }) }),
    audit: (p: IdP & { toProfileId: string }) => `transfer session ${refId(p)} to ${p.toProfileId}`,
    handler: (p: IdP & { toProfileId: string; model?: string }) => transferSession(ctx, refId(p), p.toProfileId, p.model),
  });

  app.op('sessions.handover', {
    scope: 'sessions',
    params: S.obj({ ...idProps, toProfileId: pid, model: S.optStr({ maxLength: 200 }), writerProfileId: S.optStr({ maxLength: 64 }) }),
    audit: (p: IdP & { toProfileId: string }) => `handover session ${refId(p)} to ${p.toProfileId}`,
    handler: (p: IdP & { toProfileId: string; model?: string; writerProfileId?: string }) =>
      handoverSession(ctx, refId(p), p.toProfileId, p.model, p.writerProfileId),
  });
}
