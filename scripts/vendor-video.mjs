import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const target = new URL("../src/vendor/video/", import.meta.url);
await mkdir(target, { recursive: true });
await build({
  stdin: {
    contents: `export { AudioBufferSource, BlobSource, BufferTarget, CanvasSource, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, Input, MP4, Mp4OutputFormat, Output, StreamTarget, canEncodeAudio, canEncodeVideo } from "mediabunny";
export { registerAacEncoder } from "@mediabunny/aac-encoder";`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
  },
  bundle: true,
  format: "esm",
  minify: true,
  legalComments: "inline",
  outfile: fileURLToPath(new URL("codecs.mjs", target)),
});
const aac = "node_modules/@mediabunny/aac-encoder/";
for (const [source, filename] of [
  ["node_modules/mediabunny/LICENSE", "MPL-2.0"],
  [aac + "licenses/ffmpeg/COPYING.LGPLv2.1", "COPYING.LGPLv2.1"],
  [aac + "licenses/ffmpeg/LICENSE.md", "ffmpeg-NOTICE.md"],
  [aac + "dist/bundles/mediabunny-aac-encoder.worker.js", "aac-worker.js"],
]) {
  await copyFile(source, new URL(filename, target));
}
