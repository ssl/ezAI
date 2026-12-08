// The notes the daemon itself writes into a transcript, per language.
import type { Settings } from '../../../../protocol/index.ts';

const en = {
  restarted: 'ezAI restarted while this turn was running. The session continues where it was.',
  interruptedAgain: 'ezAI was interrupted again while it resumed this turn. The turn was stopped; send a message to continue.',
  interruptedByUpdate:
    'This turn was interrupted while ezAI was being updated. The turn was stopped; send a message to continue once the update is done.',
  switchedAfterRefusal: 'Claude Code switched on its own after a refusal',
};

export type TextKey = keyof typeof en;

const TEXTS: Record<Settings['language'], Record<TextKey, string>> = {
  en,
  nl: {
    restarted: 'ezAI is herstart terwijl deze beurt liep. De sessie gaat verder waar ze was.',
    interruptedAgain:
      'ezAI werd opnieuw onderbroken tijdens het hervatten van deze beurt. De beurt is gestopt; stuur een bericht om verder te gaan.',
    interruptedByUpdate:
      'Deze beurt is onderbroken terwijl ezAI werd bijgewerkt. De beurt is gestopt; stuur een bericht om verder te gaan zodra de update klaar is.',
    switchedAfterRefusal: 'Claude Code schakelde zelf over na een weigering',
  },
};

export const text = (language: Settings['language'], key: TextKey): string => TEXTS[language][key];
