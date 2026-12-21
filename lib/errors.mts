export class ForceableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForceableError";
  }
}
