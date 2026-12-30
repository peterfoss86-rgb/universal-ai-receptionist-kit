/**
 * Patient silence handling for live calls.
 *
 * The wait starts only after the receptionist has finished speaking.
 * Any caller speech, including partial recognition, resets the wait.
 * The prompt never fires while the caller or the agent is still speaking.
 */

export interface SilenceWatchOptions {
  promptMs: number;
  secondPromptMs: number;
  hangupMs: number;
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  onFirstPrompt: () => void;
  onSecondPrompt: () => void;
  onHangup: () => void;
}

export interface SilenceWatch {
  agentStarted: () => void;
  agentFinished: () => void;
  callerActivity: () => void;
  callerStopped: () => void;
  /** Test hook: treat the current silence as having reached the next step. */
  advanceForTest: () => void;
  dispose: () => void;
  snapshot: () => {
    agentSpeaking: boolean;
    callerSpeaking: boolean;
    playbackFinished: boolean;
    prompts: number;
    silentMs: number;
  };
}

export function estimatePlaybackMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.min(20000, Math.max(900, words * 420));
}

export function createSilenceWatch(opts: SilenceWatchOptions): SilenceWatch {
  const now = opts.now ?? (() => Date.now());
  const schedule = opts.setTimeoutFn ?? setTimeout;
  const cancel = opts.clearTimeoutFn ?? clearTimeout;

  let agentSpeaking = false;
  let callerSpeaking = false;
  let playbackFinished = false;
  let prompts = 0;
  let silentMs = 0;
  let silenceStartedAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clear = () => {
    if (timer) cancel(timer);
    timer = undefined;
  };

  const currentSilentMs = () => {
    if (silenceStartedAt === null) return silentMs;
    return silentMs + Math.max(0, now() - silenceStartedAt);
  };

  const canCountSilence = () =>
    !disposed && playbackFinished && !agentSpeaking && !callerSpeaking && silenceStartedAt !== null;

  const nextThreshold = () => {
    if (prompts <= 0) return opts.promptMs;
    if (prompts === 1) return opts.promptMs + opts.secondPromptMs;
    return opts.hangupMs;
  };

  const arm = () => {
    clear();
    if (!canCountSilence()) return;
    const wait = nextThreshold() - currentSilentMs();
    timer = schedule(() => {
      timer = undefined;
      if (!canCountSilence()) return;
      const silentFor = currentSilentMs();
      if (prompts === 0 && silentFor >= opts.promptMs) {
        silentMs = silentFor;
        silenceStartedAt = null;
        prompts = 1;
        opts.onFirstPrompt();
        return;
      }
      if (prompts === 1 && silentFor >= opts.promptMs + opts.secondPromptMs) {
        silentMs = silentFor;
        silenceStartedAt = null;
        prompts = 2;
        opts.onSecondPrompt();
        return;
      }
      if (prompts >= 2 && silentFor >= opts.hangupMs) {
        opts.onHangup();
      }
    }, Math.max(0, wait));
    timer.unref?.();
  };

  const beginSilence = () => {
    playbackFinished = true;
    silenceStartedAt = now();
    arm();
  };

  return {
    agentStarted() {
      if (silenceStartedAt !== null) {
        silentMs = currentSilentMs();
        silenceStartedAt = null;
      }
      agentSpeaking = true;
      playbackFinished = false;
      clear();
    },
    agentFinished() {
      agentSpeaking = false;
      if (callerSpeaking) {
        playbackFinished = true;
        silenceStartedAt = null;
        clear();
        return;
      }
      beginSilence();
    },
    callerActivity() {
      callerSpeaking = true;
      silentMs = 0;
      silenceStartedAt = null;
      prompts = 0;
      clear();
    },
    callerStopped() {
      callerSpeaking = false;
      if (agentSpeaking || !playbackFinished) return;
      beginSilence();
    },
    advanceForTest() {
      if (agentSpeaking || callerSpeaking) return;
      if (prompts === 0) {
        prompts = 1;
        silentMs = opts.promptMs;
        opts.onFirstPrompt();
        return;
      }
      if (prompts === 1) {
        prompts = 2;
        silentMs = opts.promptMs + opts.secondPromptMs;
        opts.onSecondPrompt();
        return;
      }
      opts.onHangup();
    },
    dispose() {
      disposed = true;
      clear();
    },
    snapshot() {
      return {
        agentSpeaking,
        callerSpeaking,
        playbackFinished,
        prompts,
        silentMs: currentSilentMs(),
      };
    },
  };
}
