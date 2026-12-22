// Room timestamps use the server clock. Favor the recent poll with the
// smallest round-trip time to reduce the effect of delayed responses.
const CLOCK_SAMPLES = 8;
const HARD_SEEK_SECONDS = 0.5;
const RATE_DEADBAND_SECONDS = 0.08;

export function createSync(video, { send, onBlocked = () => {} }) {
  const clockSamples = [];
  let offset = 0;
  let playback;
  let appliedRevision;
  let timer;
  let rateTimer;
  let playAttempt;
  let blocked = false;
  let destroyed = false;

  function seek(position) {
    const bounded = Number.isFinite(video.duration)
      ? Math.min(video.duration, position)
      : position;
    if (Math.abs(video.currentTime - bounded) > 0.01) {
      video.currentTime = bounded;
    }
  }

  function start() {
    if (playAttempt) return playAttempt;
    const attempt = Promise.resolve(video.play()).then(
      () => {
        blocked = false;
        if (!destroyed) onBlocked(false);
        return true;
      },
      (error) => {
        if (!destroyed && error.name === 'NotAllowedError') {
          blocked = true;
          onBlocked(true);
        }
        return false;
      },
    ).finally(() => {
      playAttempt = undefined;
    });
    playAttempt = attempt;
    return attempt;
  }

  function reconcile() {
    clearTimeout(timer);
    if (!playback || destroyed) return;

    const elapsed = Date.now() + offset - playback.at;
    clearTimeout(rateTimer);
    const changed = appliedRevision !== playback.revision;
    appliedRevision = playback.revision;
    if (!playback.playing || elapsed < 0) {
      if (!video.paused) video.pause();
      video.playbackRate = 1;
      seek(playback.position);
      if (playback.playing) timer = setTimeout(reconcile, -elapsed);
      return;
    }

    const target = playback.position + elapsed / 1000;
    const drift = target - video.currentTime;
    if (changed || video.paused || Math.abs(drift) >= HARD_SEEK_SECONDS) {
      seek(target);
      video.playbackRate = 1;
    } else {
      video.playbackRate = Math.abs(drift) < RATE_DEADBAND_SECONDS
        ? 1
        : 1 + Math.max(-0.05, Math.min(0.05, drift * 0.2));
      if (video.playbackRate !== 1) {
        rateTimer = setTimeout(() => { video.playbackRate = 1; }, 1200);
      }
    }

    if (video.paused && !blocked && !(target >= video.duration)) {
      void start();
    }
  }

  function accept(next) {
    if (destroyed || (playback && next.revision < playback.revision)) return;
    playback = next;
    reconcile();
  }

  function update(snapshot, sentMs, receivedMs) {
    if (destroyed) return;
    const roundTrip = receivedMs - sentMs;
    clockSamples.push({
      roundTrip,
      offset: snapshot.now - (sentMs + roundTrip / 2),
    });
    if (clockSamples.length > CLOCK_SAMPLES) clockSamples.shift();
    offset = clockSamples.reduce((best, sample) =>
      sample.roundTrip <= best.roundTrip ? sample : best,
    ).offset;
    accept(snapshot.playback);
  }

  async function control(playing, position = video.currentTime) {
    const next = await send({ playing, position });
    accept(next);
    return next;
  }

  async function unlock() {
    if (destroyed) return false;
    const started = await start();
    if (destroyed) return false;
    if (started && (!playback?.playing || Date.now() + offset < playback.at)) {
      video.pause();
    }
    reconcile();
    return started;
  }

  function destroy() {
    destroyed = true;
    clearTimeout(timer);
    clearTimeout(rateTimer);
    video.playbackRate = 1;
  }

  return { update, control, unlock, destroy };
}
