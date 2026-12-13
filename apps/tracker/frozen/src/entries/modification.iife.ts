import { init } from './modification.ts';

(
  window as Window & { IntemptModification?: { init: typeof init } }
).IntemptModification = { init };
