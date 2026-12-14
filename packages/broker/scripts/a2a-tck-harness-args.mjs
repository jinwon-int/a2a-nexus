export function parseHarnessArgs(argv) {
  const passthroughIndex = argv.indexOf("--");
  const harnessArgs = passthroughIndex >= 0 ? argv.slice(0, passthroughIndex) : argv;
  const pytestArgs = passthroughIndex >= 0 ? argv.slice(passthroughIndex + 1) : [];
  const levelIndex = harnessArgs.indexOf("--level");
  const transportIndex = harnessArgs.indexOf("--transport");
  const sutUrlIndex = harnessArgs.indexOf("--sut-url");
  return {
    selfCheck: harnessArgs.includes("--self-check"),
    verbose: harnessArgs.includes("--verbose"),
    level: levelIndex >= 0 ? harnessArgs[levelIndex + 1] : "must",
    transport: transportIndex >= 0 ? harnessArgs[transportIndex + 1] : "jsonrpc",
    sutUrl: sutUrlIndex >= 0 ? normalizeSutUrl(harnessArgs[sutUrlIndex + 1]) : undefined,
    pytestArgs,
  };
}

/**
 * `--sut-url` points the harness at an already-running system under test (any
 * process, any implementation) instead of booting the in-repo TS broker in this
 * process (#2629). Loopback only: the harness and the TCK send unauthenticated
 * conformance traffic, which must never reach a shared or production broker.
 */
export function normalizeSutUrl(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("--sut-url requires a URL argument");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--sut-url is not a URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`--sut-url must be http(s): ${value}`);
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error(`--sut-url must be a loopback URL (127.0.0.1, localhost, [::1]): ${value}`);
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`--sut-url must be an origin without path, query, or fragment: ${value}`);
  }
  return url.origin;
}

export function buildRunTckArgs({ runTckPath, baseUrl, level, transport, verbose = false, pytestArgs = [] }) {
  const args = [runTckPath, "--sut-host", baseUrl, "--transport", transport, "--level", level];
  if (verbose) args.push("--verbose");
  if (pytestArgs.length > 0) args.push("--", ...pytestArgs);
  return args;
}
