import pako from "pako";

self.onmessage = ({ data }) => {
  const bytes = pako.ungzip(new Uint8Array(data));
  self.postMessage(bytes, [bytes.buffer]);
};
