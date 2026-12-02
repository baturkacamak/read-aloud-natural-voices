import assert from "node:assert/strict";
import * as video from "../src/video-export-background.js";

let created = 0;
let sends = 0;
let missing = true;
let rejected = false;
globalThis.chrome = {
  offscreen: { async createDocument() { created++; } },
  runtime: {
    getManifest: () => ({ permissions: ["offscreen"] }),
    getURL: page => "chrome-extension://fixture/" + page,
    async getContexts() { return created ? [{}] : []; },
    async sendMessage() {
      sends++;
      if (missing) {
        missing = false;
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      return rejected ? { ok: false, error: "Job rejected" } : { ok: true };
    },
  },
};

const connection = video.createVideoConnection(key => key);
await connection.send("run", "fixture");
assert.equal(created, 1, "the encoder opens once");
assert.equal(sends, 2, "a temporarily missing receiver is retried");

rejected = true;
await assert.rejects(connection.send("run", "fixture"), /Job rejected/);
assert.equal(sends, 3, "an explicit job error is not retried");
console.log("MP4 connection: late receiver and explicit job error checked.");
