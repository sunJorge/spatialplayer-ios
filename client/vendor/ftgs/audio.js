/** One embedded audio track, following the player's scene clock. */
export class AudioTrack {
  #element;
  #url;
  #events = new AbortController();
  #notify;
  #status = "ready";
  #error = null;
  #attempted = false;
  #request = 0;
  #time = 0;

  constructor(blob, onChange) {
    this.#notify = onChange;
    this.#element = new Audio();
    const audio = this.#element;
    audio.preload = "auto";
    const options = { signal: this.#events.signal };
    audio.addEventListener(
      "loadedmetadata",
      () => {
        this.#seek(this.#time);
        this.#notify();
      },
      options,
    );
    audio.addEventListener(
      "ended",
      () => {
        if (audio.ended) this.#change("ended");
      },
      options,
    );
    audio.addEventListener(
      "error",
      () => {
        this.#error =
          "The embedded audio could not be decoded by this browser.";
        this.#change("error");
      },
      options,
    );
    audio.src = this.#url = URL.createObjectURL(blob);
  }

  get state() {
    const audio = this.#element;
    return {
      status: this.#status,
      currentTime: audio.currentTime,
      duration: Number.isFinite(audio.duration) ? audio.duration : null,
      paused: Boolean(audio.paused),
      readyState: Number(audio.readyState) || 0,
      error: this.#error,
    };
  }
  getMetrics() {
    const audio = this.#element;
    return {
      status: this.#status,
      currentTime: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
      duration: Number.isFinite(audio.duration) ? audio.duration : null,
      paused: Boolean(audio.paused),
      readyState: Number(audio.readyState) || 0,
      error: this.#error,
    };
  }
  #change(status) {
    if (this.#events.signal.aborted || this.#status === status) return;
    this.#status = status;
    this.#notify();
  }
  #seek(time) {
    this.#time = time;
    if (this.#element.readyState > 0) {
      const dur = this.#element.duration;
      if (
        (this.#element.ended || this.#status === "ended") &&
        (!Number.isFinite(dur) || time < dur)
      )
        this.#attempted = false;
      this.#element.currentTime = Number.isFinite(dur)
        ? Math.max(0, Math.min(time, dur))
        : Math.max(0, time);
    }
  }

  sync(time, { playing, playbackRate, muted, volume }, seek = false) {
    if (this.#events.signal.aborted) return;
    const audio = this.#element;
    if (audio.muted !== muted) audio.muted = muted;
    if (audio.volume !== volume) audio.volume = volume;
    if (audio.playbackRate !== playbackRate) audio.playbackRate = playbackRate;
    this.#time = time;
    // Correct stalls, loop boundaries and seeks cleanly within 35ms A/V sync tolerance.
    if (
      seek ||
      (this.#status === "playing" && Math.abs(audio.currentTime - time) > 0.035)
    )
      this.#seek(time);
    if (
      !playing ||
      (Number.isFinite(audio.duration) && time >= audio.duration)
    ) {
      this.pause();
      return;
    }
    if (this.#attempted || this.#status === "error") return;
    this.#attempted = true;
    const request = ++this.#request;
    this.#change("ready");
    audio
      .play()
      .then(() => {
        if (request === this.#request && !this.#events.signal.aborted)
          this.#change("playing");
      })
      .catch((error) => {
        if (request !== this.#request || this.#events.signal.aborted) return;
        if (error.name === "NotAllowedError") this.#change("blocked");
        else if (error.name !== "AbortError") {
          this.#error =
            "The embedded audio could not be played by this browser.";
          this.#change("error");
        }
      });
  }

  retry() {
    this.#attempted = false;
  }
  pause() {
    this.#request++;
    this.#attempted = false;
    this.#element.pause();
    if (this.#status === "playing") this.#change("paused");
  }
  destroy() {
    this.#events.abort();
    this.pause();
    this.#element.removeAttribute("src");
    this.#element.load();
    URL.revokeObjectURL(this.#url);
  }
}
