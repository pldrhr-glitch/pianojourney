/* Single-note microphone input. No profile or progress storage is touched. */
(function (root) {
  'use strict';
  const VERSION = '0.4.1';
  const names = ['C', 'Cis', 'D', 'Dis', 'E', 'F', 'Fis', 'G', 'Gis', 'A', 'B', 'H'];
  function note(frequency) {
    const midi = Math.round(69 + 12 * Math.log2(frequency / 440));
    return { midi, name: names[midi % 12] + (Math.floor(midi / 12) - 1),
      cents: Math.round(1200 * Math.log2(frequency / (440 * 2 ** ((midi - 69) / 12)))) };
  }
  // YIN normalized difference, with DC removal and interpolated period.
  // Supported single-note range: C2–C7 (all current lessons are inside it).
  function detect(samples, sampleRate, threshold = 0.002) {
    const length = samples.length;
    let mean = 0, power = 0, peak = 0;
    for (const x of samples) mean += x;
    mean /= length;
    for (const x of samples) { power += (x - mean) ** 2; peak = Math.max(peak, Math.abs(x)); }
    const rms = Math.sqrt(power / length);
    const result = { rms, peak, frequency: null, confidence: 0 };
    if (rms < threshold) return result;
    const min = Math.max(2, Math.floor(sampleRate / 2150));
    const max = Math.min(Math.ceil(sampleRate / 63), Math.floor(length / 2) - 1);
    const windowSize = length - max;
    const difference = new Float32Array(max + 1);
    let sum = 0;
    for (let lag = 1; lag <= max; lag++) {
      let value = 0;
      for (let i = 0; i < windowSize; i++) value += (samples[i] - samples[i + lag]) ** 2;
      sum += value;
      difference[lag] = sum ? value * lag / sum : 1;
    }
    for (let lag = min; lag < max; lag++) {
      if (difference[lag] >= 0.15) continue;
      while (lag < max && difference[lag + 1] < difference[lag]) lag++;
      if (lag >= max) return result;
      // Piano overtones can make half a period look plausible. Check longer
      // integer periods before accepting the first YIN dip. Require a material
      // improvement, so a pure C4 is not arbitrarily relabelled C3/C2.
      const firstLag = lag;
      const dip = at => {
        const curvature = difference[at - 1] + difference[at + 1] - 2 * difference[at];
        return Math.max(0, difference[at] - (curvature > 0 ? (difference[at + 1] - difference[at - 1]) ** 2 / (8 * curvature) : 0));
      };
      for (const multiple of [2, 3, 4]) {
        const center = firstLag * multiple;
        const radius = Math.max(2, Math.ceil(center * 0.015));
        if (center + radius >= max) break;
        let best = center;
        for (let probe = center - radius; probe <= center + radius; probe++) {
          if (difference[probe] < difference[best]) best = probe;
        }
        if (dip(best) < dip(lag) * 0.25 && dip(lag) - dip(best) > 0.008) lag = best;
      }
      const left = difference[lag - 1], mid = difference[lag], right = difference[lag + 1];
      const denominator = 2 * (2 * mid - left - right);
      const offset = denominator ? (right - left) / denominator : 0;
      const frequency = sampleRate / (lag + Math.max(-1, Math.min(1, offset)));
      if (frequency < 65 || frequency > 2100) return result;
      return { ...result, frequency, confidence: 1 - mid, ...note(frequency) };
    }
    return result;
  }
  function errorMessage(error) {
    const messages = {
      NotAllowedError: 'Mikrofonzugriff blockiert. Erlaube das Mikrofon in den Website-Einstellungen und in den Datenschutz-Einstellungen von iOS/Windows. Öffne die App direkt in Safari, Edge oder Chrome, nicht in einer eingebetteten Vorschau.',
      SecurityError: 'Der Browser sperrt den Mikrofonzugriff. Öffne die HTTPS-App direkt im Browser und prüfe die Website-Berechtigung.',
      NotFoundError: 'Kein Mikrofon gefunden. Verbinde oder aktiviere ein Eingabegerät in den Systemeinstellungen.',
      NotReadableError: 'Das Mikrofon lässt sich nicht öffnen. Prüfe das Eingabegerät und schließe andere Apps, die es möglicherweise belegen.',
      AbortError: 'Der Mikrofonstart wurde unterbrochen. Bitte erneut starten.',
      OverconstrainedError: 'Das Mikrofon unterstützt die angefragten Audioeinstellungen nicht.',
      InvalidStateError: 'Die Seite ist nicht aktiv. Öffne die App im Vordergrund und starte erneut.'
    };
    return messages[error.name] || ('Mikrofonfehler (' + (error.name || 'unbekannt') + '): ' + error.message);
  }
  function mount({ getContext, onNote, onStream, ignored }) {
    const $ = id => document.getElementById(id);
    const button = $('mic');
    const panel = document.createElement('details');
    panel.id = 'mic-diagnostics';
    panel.open = true;
    panel.innerHTML = `<summary>Mikrofon-Diagnose · Version ${VERSION}</summary>
      <p id="mic-message" role="status">Mikrofon starten und einen einzelnen Klavierton spielen.</p>
      <label>Eingangspegel <meter id="mic-level" min="0" max="100" value="0">0</meter> <output id="mic-db">– dBFS</output></label>
      <div class="toolbar"><span>Frequenz: <output id="mic-hz">–</output></span><span>Note: <output id="mic-note">–</output></span></div>
      <p class="muted" id="mic-state">Audio: aus · Berechtigung: noch nicht angefragt</p>
      <label>Empfindlichkeit <select id="mic-sensitivity"><option value="0.002">Normal</option><option value="0.0007">Leise Töne</option><option value="0.006">Laute Umgebung</option></select></label>
      <p class="muted">Einzeltöne C2–C7, ohne Pedal. C4 = mittleres C, A4 = 440 Hz, H = englisches B, B = englisches B♭. Für Akkorde MIDI verwenden. Kopfhörer vermeiden Rückkopplungen durch Vorspiel und Metronom.</p>`;
    $('status').after(panel);
    let context, stream, source, analyser, frame, starting = false, generation = 0;
    let permission = 'noch nicht angefragt', held = null, candidate = null, count = 0, silentSince = null;
    let last = 0, lastSignal = 0, permissionStatus;
    const message = text => { $('mic-message').textContent = text; };
    const state = () => {
      const track = stream && stream.getAudioTracks()[0];
      $('mic-state').textContent = `Audio: ${context ? context.state : 'aus'} · Berechtigung: ${permission}` +
        (track ? ` · Eingang: ${track.label || 'Standardmikrofon'} · ${context.sampleRate} Hz · ${track.muted ? 'stumm' : track.readyState}` : '');
    };
    const resetNotes = () => { held = candidate = null; count = 0; silentSince = null; };
    function stop(text = 'Mikrofon aus.') {
      generation++;
      starting = false;
      cancelAnimationFrame(frame);
      if (source) source.disconnect();
      if (analyser) analyser.disconnect();
      if (stream) { for (const track of stream.getTracks()) { track.onended = track.onmute = track.onunmute = null; track.stop(); } }
      source = analyser = stream = null;
      onStream(null);
      resetNotes();
      button.textContent = 'Mikrofon starten';
      $('mic-level').value = 0;
      $('mic-db').textContent = '– dBFS';
      $('mic-hz').textContent = $('mic-note').textContent = '–';
      $('status').textContent = text;
      message(text); state();
    }
    button.onclick = async () => {
      if (stream || starting) { stop(); return; }
      panel.open = true;
      if (!window.isSecureContext) { message('Mikrofon benötigt HTTPS oder localhost. Öffne die veröffentlichte HTTPS-App.'); return; }
      if (!navigator.mediaDevices?.getUserMedia) { message('Dieser Browser bietet keinen Mikrofonzugriff. Öffne die App direkt in einem aktuellen Safari, Edge oder Chrome.'); return; }
      if (!(window.AudioContext || window.webkitAudioContext)) { message('Web Audio wird von diesem Browser nicht unterstützt.'); return; }
      const token = ++generation;
      starting = true;
      button.textContent = 'Mikrofonstart abbrechen';
      message('Mikrofonfreigabe wird angefragt. Bitte den Browserdialog bestätigen.');
      permission = 'angefragt';
      let resume;
      try {
        // Must run synchronously in the click handler, before getUserMedia awaits.
        context = getContext();
        resume = Promise.resolve(context.resume()).then(() => null, error => error);
        state();
        let acquired;
        try {
          acquired = await navigator.mediaDevices.getUserMedia({ audio: {
            echoCancellation: false, noiseSuppression: false, autoGainControl: false
          }});
        } catch (error) {
          if (error.name !== 'OverconstrainedError' || token !== generation) throw error;
          acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
        if (token !== generation) { acquired.getTracks().forEach(track => track.stop()); return; }
        stream = acquired;
        permission = 'erlaubt';
        onStream(stream);
        // Some mobile browsers leave resume pending after an interruption.
        // Continue to the visible state diagnostic instead of hanging forever.
        let resumeTimer;
        const resumeError = await Promise.race([resume, new Promise(resolve => {
          resumeTimer = setTimeout(() => resolve(null), 2000);
        })]);
        clearTimeout(resumeTimer);
        if (token !== generation) return;
        if (resumeError) throw resumeError;
        starting = false;
        analyser = context.createAnalyser();
        analyser.fftSize = 4096;
        source = context.createMediaStreamSource(stream);
        source.connect(analyser); // Never route microphone audio to speakers.
        const buffer = new Float32Array(analyser.fftSize);
        resetNotes();
        last = 0; lastSignal = performance.now();
        for (const track of stream.getTracks()) {
          track.onended = () => stop('Mikrofonverbindung beendet. Gerät prüfen und erneut starten.');
          track.onmute = () => { message('Der Mikrofoneingang ist stummgeschaltet oder unterbrochen. Prüfe das Gerät.'); state(); };
          track.onunmute = state;
        }
        button.textContent = 'Mikrofon stoppen';
        $('status').textContent = 'Mikrofon aktiv – Diagnose siehe unten.';
        function loop(time) {
          if (token !== generation) return;
          frame = requestAnimationFrame(loop);
          if (time - last < 70) return;
          last = time; state();
          if (context.state !== 'running') {
            resetNotes();
            $('mic-hz').textContent = $('mic-note').textContent = '–';
            message('Audio ist pausiert (' + context.state + '). Mikrofon stoppen und erneut starten, während die App im Vordergrund ist.');
            return;
          }
          analyser.getFloatTimeDomainData(buffer);
          const threshold = +$('mic-sensitivity').value;
          const result = detect(buffer, context.sampleRate, threshold);
          const db = result.rms ? 20 * Math.log10(result.rms) : -100;
          $('mic-level').value = Math.max(0, Math.min(100, (db + 80) * 1.25));
          $('mic-db').textContent = result.rms ? db.toFixed(1) + ' dBFS' : '−∞ dBFS';
          $('mic-hz').textContent = result.frequency ? result.frequency.toFixed(1) + ' Hz' : '–';
          $('mic-note').textContent = result.frequency ? `${result.name} (${result.cents > 0 ? '+' : ''}${result.cents} Cent)` : '–';
          if (result.rms >= threshold) lastSignal = time;
          if (ignored(time)) { resetNotes(); message('App-Vorspiel aktiv – Tonbewertung kurz pausiert.'); return; }
          if (result.rms < threshold) {
            candidate = null; count = 0;
            if (silentSince === null) silentSince = time;
            if (time - silentSince >= 100) held = null;
            message(time - lastSignal > 4000 ? 'Kein ausreichendes Eingangssignal. Prüfe das gewählte Systemmikrofon, spiele näher am Gerät oder wähle „Leise Töne“.' : 'Bereit – spiele einen einzelnen Ton.');
            return;
          }
          silentSince = null;
          if (!result.frequency) { candidate = null; count = 0; message('Signal vorhanden, aber kein eindeutiger Einzelton. Ohne Pedal spielen, Nebengeräusche reduzieren.'); return; }
          message(result.peak > 0.98 ? 'Eingang übersteuert. Gerät weiter vom Klavier entfernen oder Eingangslautstärke reduzieren.' : 'Einzelton erkannt. Für denselben Ton erneut kurz loslassen und anschlagen.');
          if (result.midi === candidate) count++; else { candidate = result.midi; count = 1; }
          if (count >= 2 && held !== candidate) { held = candidate; onNote(candidate); }
        }
        frame = requestAnimationFrame(loop);
        state();
      } catch (error) {
        if (token !== generation) return;
        if (error.name === 'NotAllowedError') permission = 'blockiert';
        stop(errorMessage(error));
      }
    };
    // Permission API is optional (not consistently supported by Safari).
    if (navigator.permissions?.query) navigator.permissions.query({ name: 'microphone' }).then(result => {
      permissionStatus = result;
      const update = () => { permission = ({ granted: 'erlaubt', denied: 'blockiert', prompt: 'Rückfrage erforderlich' })[result.state] || result.state; state(); };
      permissionStatus.onchange = update; update();
    }).catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && (stream || starting)) stop('Mikrofon beim Verlassen der App gestoppt. Zum Fortsetzen erneut starten.');
    });
    window.addEventListener('pagehide', () => stop());
    return { stop };
  }
  const api = { VERSION, detect, note, errorMessage, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PianoMicrophone = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
