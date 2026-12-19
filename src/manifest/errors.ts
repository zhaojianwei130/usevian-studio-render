export class ManifestError extends Error {
  readonly code: "invalid_manifest" | "unsupported_feature";

  constructor(readonly reason: string, readonly path: string) {
    super(`${reason} @ ${path}`);
    this.code = reason === "unsupported_feature" ? reason : "invalid_manifest";
  }
}

export function invalid(path: string, reason = "invalid_structure"): never {
  throw new ManifestError(reason, path);
}
