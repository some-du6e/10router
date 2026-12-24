// What a failed generation says about: the request (same on every account), the
// account (try another), an account without the feature (try another, lock
// none), or the upstream, where a clip may already exist (never sent again).
export type AudioBlame = "request" | "account" | "unsupported" | "upstream";

export class AudioError extends Error {
  status: number;
  blame: AudioBlame;

  constructor(status: number, message: string, blame: AudioBlame) {
    super(message);
    this.name = "AudioError";
    this.status = status;
    this.blame = blame;
  }
}
