// One unlit triangle, packaged both as GLB and as a glTF with an external buffer.
const vertices = Buffer.from(new Float32Array([-1,-1,0, 1,-1,0, 0,1,0]).buffer);
const model = {
  asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
  extensionsUsed: ["KHR_materials_unlit"],
  materials: [{ extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: [0.04, 0.32, 0.95, 1] } }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [-1,-1,0], max: [1,1,0] }],
  bufferViews: [{ buffer: 0, byteLength: vertices.length }], buffers: [{ byteLength: vertices.length }],
};
// Add a translation track to the external buffer only. The GLB stays static.
export const mesh = Buffer.concat([vertices, Buffer.from(new Float32Array([0, 2, -0.25, 0, 0, 0.25, 0, 0]).buffer)]);
export const gltf = Buffer.from(JSON.stringify({
  ...model, buffers: [{ byteLength: mesh.length, uri: "../mesh%20%26.bin" }],
  bufferViews: [...model.bufferViews, { buffer: 0, byteOffset: vertices.length, byteLength: 32 }],
  accessors: [...model.accessors,
    { bufferView: 1, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [2] },
    { bufferView: 1, byteOffset: 8, componentType: 5126, count: 2, type: "VEC3" }],
  animations: [{ channels: [{ sampler: 0, target: { node: 0, path: "translation" } }], samplers: [{ input: 1, output: 2 }] }],
}));
const json = Buffer.from(JSON.stringify(model));
const padded = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 32)]);
const words = (...values) => Buffer.from(new Uint32Array(values).buffer);
export const glb = Buffer.concat([
  words(0x46546c67, 2, 28 + padded.length + vertices.length, padded.length, 0x4e4f534a),
  padded, words(vertices.length, 0x004e4942), vertices,
]);

// Half a second of 8-bit mono PCM.
export const wav = Buffer.concat([
  Buffer.from("RIFF"), words(4036), Buffer.from("WAVEfmt "), words(16, 0x10001, 8000, 8000, 0x80001),
  Buffer.from("data"), words(4000), Buffer.from(Array.from({ length: 4000 }, (_, i) => 128 + 32 * Math.sin(i * Math.PI * 0.11))),
]);

export async function recordMedia(page) {
  const { png, video } = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    document.body.append(canvas);
    const stream = canvas.captureStream(20);
    const [track] = stream.getVideoTracks();
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const done = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start(100);
    for (let i = 0; i < 10; i++) {
      ctx.fillStyle = "#19375a";
      ctx.fillRect(0, 0, 320, 180);
      ctx.fillStyle = "#73b9ff";
      ctx.fillRect(80 + i * 12, 60, 60, 60);
      track.requestFrame();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    recorder.stop();
    await done;
    track.stop();
    return { png: canvas.toDataURL().split(",")[1], video: [...new Uint8Array(await new Blob(chunks).arrayBuffer())] };
  });
  return { png: Buffer.from(png, "base64"), video: Buffer.from(video) };
}
