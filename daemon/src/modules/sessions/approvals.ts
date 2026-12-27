import type { PendingApproval, PermissionMode } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import { isBrowserTool, NAVIGATION_BROWSER_TOOLS, READ_ONLY_BROWSER_TOOLS } from '../../sessions/browser-tools.ts';
import { isComputerTool, READ_ONLY_COMPUTER_TOOLS } from '../../sessions/computer-tools.ts';
import { isImageTool } from '../../sessions/image-tools.ts';
import type { ApprovalDecision, ApprovalRequest } from '../../sessions/runtime.ts';
import { isSessionTool } from '../../sessions/session-tools.ts';
import { getSettings } from '../core-modules.ts';
import { describeRule, isAllowed, requestedPage, ruleFor, ruleTool } from './allow-rules.ts';
import { type LiveTurn, type SessionsCtx, setStatus } from './context.ts';

function approvalTimeoutMs(ctx: SessionsCtx): number | null {
  try {
    const s = getSettings(ctx.app).approvalTimeoutSec;
    return typeof s === 'number' && s > 0 ? s * 1000 : null;
  } catch {
    return null;
  }
}

/** What the session's mode decides about a browser tool before anyone is asked; null leaves it to the user. */
export function browserVerdict(mode: PermissionMode | undefined, tool: string): boolean | null {
  if (!isBrowserTool(tool)) return null;
  if (READ_ONLY_BROWSER_TOOLS.includes(tool) || mode === 'bypass') return true;
  if (mode === 'plan') return false;
  if (mode === 'accept-edits' && NAVIGATION_BROWSER_TOOLS.includes(tool)) return true;
  return null;
}

/** What the session's mode decides about a computer tool before anyone is asked: looking runs, acting asks unless in bypass. */
export function computerVerdict(mode: PermissionMode | undefined, tool: string): boolean | null {
  if (!isComputerTool(tool)) return null;
  if (READ_ONLY_COMPUTER_TOOLS.includes(tool) || mode === 'bypass') return true;
  if (mode === 'plan') return false;
  return null;
}

/** Tools that put a question to the user: only the user can answer them, in every mode. */
const QUESTIONS = ['AskUserQuestion', 'ExitPlanMode'];

/** In bypass nothing is asked. Claude Code still asks there for what its own safety checks stop, so the mode is applied here too. */
function bypassed(mode: PermissionMode | undefined, req: ApprovalRequest): boolean {
  return mode === 'bypass' && !req.askRule && !QUESTIONS.includes(req.tool);
}

/** Whether a page of `origin` may stay loaded without asking: in bypass, or when the session allowed that origin. */
export function pageAllowed(ctx: SessionsCtx, id: string, origin: string): boolean {
  const row = ctx.store.get(id);
  if (!row) return false;
  return row.permissionMode === 'bypass' || ctx.store.allowRules(id, ruleTool('mcp__browser__navigate')).includes(origin);
}

/**
 * An aborted turn or a timeout denies. The engine asks nothing for the session tools: the daemon asks itself, where it
 * must, once it knows the target (`own`).
 */
export function requestApproval(
  ctx: SessionsCtx,
  id: string,
  live: LiveTurn,
  req: ApprovalRequest,
  opts: { own?: boolean } = {},
): Promise<ApprovalDecision> {
  const { app, store } = ctx;
  return new Promise<ApprovalDecision>((resolveP) => {
    const row = store.get(id);
    if ((!opts.own && isSessionTool(req.tool)) || isImageTool(req.tool)) return resolveP({ allow: true });
    // the mode is read per request, so a change during the turn holds for the next tool call
    const verdict = browserVerdict(row?.permissionMode, req.tool) ?? computerVerdict(row?.permissionMode, req.tool);
    if (verdict !== null) return resolveP({ allow: verdict });
    if (bypassed(live.fixedMode ?? row?.permissionMode, req)) return resolveP({ allow: true });
    // file rules hold inside the working folder only
    const cwd = row?.cwd ?? null;
    const tool = ruleTool(req.tool);
    if (isAllowed(store.allowRules(id, tool), req, cwd)) return resolveP({ allow: true });
    const aid = app.newId();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (d: ApprovalDecision) => {
      if (!live.pending.delete(aid)) return;
      live.requests.delete(aid);
      if (timer) clearTimeout(timer);
      live.ctl.signal.removeEventListener('abort', onAbort);
      // in the db, so the answer still holds after a daemon restart
      const scope = d.allow && d.remember === 'session' ? ruleFor(req, cwd) : null;
      if (scope !== null) store.allowRule(id, tool, scope);
      if (!live.ctl.signal.aborted && live.pending.size === 0) setStatus(ctx, id, 'running');
      resolveP(d);
    };
    const onAbort = () => finish({ allow: false });
    live.pending.set(aid, finish);
    const url = requestedPage(req);
    // the client words its lasting answer from this, so what it offers is what the daemon stores
    const pending: PendingApproval = {
      aid,
      tool: req.tool,
      input: req.input,
      ...(req.suggestions ? { suggestions: req.suggestions } : {}),
      remember: describeRule(req, cwd),
      ...(url !== null ? { url } : {}),
    };
    live.requests.set(aid, pending);
    live.ctl.signal.addEventListener('abort', onAbort, { once: true });
    const ms = approvalTimeoutMs(ctx);
    if (ms) timer = setTimeout(() => finish({ allow: false }), ms);
    setStatus(ctx, id, 'waiting_approval');
    ctx.emit('session.approval', { sid: id, ...pending }, 'sessions');
  });
}

export function decideApproval(ctx: SessionsCtx, id: string, aid: string, decision: ApprovalDecision): void {
  const fn = ctx.lives.get(id)?.pending.get(aid);
  if (!fn) throw new ProtoErr('not_found', `no pending approval ${aid}`);
  fn(decision);
}
