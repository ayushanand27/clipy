/**
 * A stand-in for sherpa-onnx-node in localRecovery.test.ts: the same
 * OfflineRecognizer.createAsync / createStream / decodeAsync shape, with no
 * native code. What it does is read from the fake model file named in the
 * recognizer config (modelConfig.nemoCtc.model), a JSON object:
 *
 *   mode     "ok" (default), "crash-once" (exit on the `crashOn`th decode of
 *            a child, the first time only), "crash-always" (exit on every
 *            decode), "throw-load" (createAsync throws), "die-load"
 *            (createAsync exits the process)
 *   crashOn  decode number for "crash-once", counted per child (default 2)
 *   marker   file created when "crash-once" has crashed, so the restarted
 *            child (which counts from 1 again) does not crash too
 *   loads    file that gets one line per createAsync, to count children
 *   dieOnLoads  load numbers (1 = the first child's, counted across children
 *            through `loads`) on which createAsync exits the process, in any
 *            mode, e.g. [1] for a first child that dies while loading
 */
"use strict";
const fs = require("node:fs");

function behaviour(config) {
  const file = config && config.modelConfig && config.modelConfig.nemoCtc && config.modelConfig.nemoCtc.model;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

class OfflineRecognizer {
  static async createAsync(config) {
    const b = behaviour(config);
    if (b.loads) fs.appendFileSync(b.loads, "load\n");
    if (b.dieOnLoads && b.dieOnLoads.includes(fs.readFileSync(b.loads, "utf8").split("\n").filter(Boolean).length)) process.exit(1);
    if (b.mode === "throw-load") throw new Error("fake engine: bad weights\nsecond line");
    if (b.mode === "die-load") process.exit(1);
    return new OfflineRecognizer(b);
  }

  constructor(b) {
    this.b = b;
    this.decodes = 0;
  }

  createStream() {
    const stream = { samples: 0 };
    stream.acceptWaveform = (w) => {
      stream.samples += w.samples.length;
    };
    return stream;
  }

  async decodeAsync(stream) {
    this.decodes++;
    const b = this.b;
    if (b.mode === "crash-always") process.exit(1);
    if (b.mode === "crash-once" && this.decodes === (b.crashOn || 2) && !fs.existsSync(b.marker)) {
      fs.writeFileSync(b.marker, "crashed");
      process.exit(1);
    }
    // Like Parakeet: a token with its time (seconds into the piece) every 2 s.
    const tokens = [];
    const timestamps = [];
    for (let t = 1; t < stream.samples / 16000; t += 2) {
      tokens.push(" word");
      timestamps.push(t);
    }
    return { text: tokens.join(""), tokens, timestamps };
  }
}

module.exports = { OfflineRecognizer };
