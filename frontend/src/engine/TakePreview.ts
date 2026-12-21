/** One private take at a time. Every preview needs a fresh authorized load. */
export class TakePreview {
  private stopCurrent?: () => void;

  async play(
    load: (signal: AbortSignal) => Promise<Blob>,
    signal: AbortSignal,
    onPlaying: () => void,
  ): Promise<void> {
    if (signal.aborted) return;
    this.stop();
    const ctx = new AudioContext();
    const request = new AbortController();
    let source: AudioBufferSourceNode | undefined;
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });

    const stop = () => {
      // A delayed ended event must never stop the replacement preview.
      if (this.stopCurrent !== stop) return;
      this.stopCurrent = undefined;
      signal.removeEventListener('abort', stop);
      request.abort();
      if (source) {
        source.onended = null;
        try { source.stop(); } catch { /* Already ended on older WebKit. */ }
        source.disconnect();
      }
      void ctx.close().catch(() => {});
      finish();
    };
    this.stopCurrent = stop;
    signal.addEventListener('abort', stop, { once: true });

    const prepare = async () => {
      // Resume before the first await, while still inside the user's click.
      await ctx.resume();
      request.signal.throwIfAborted();
      const blob = await load(request.signal);
      request.signal.throwIfAborted();
      const bytes = await blob.arrayBuffer();
      request.signal.throwIfAborted();
      return ctx.decodeAudioData(bytes);
    };

    try {
      // Neither a suspended context nor an in-flight decode can be cancelled.
      const buffer = await Promise.race([prepare(), ended]);
      if (!buffer || request.signal.aborted) return;
      source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.onended = stop;
      source.start();
      onPlaying();
      await ended;
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      stop();
    }
  }

  stop(): void {
    this.stopCurrent?.();
  }
}
