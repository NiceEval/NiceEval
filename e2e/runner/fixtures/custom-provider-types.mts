import { Effect } from "effect";
import { defineSandbox, type CustomCaseMaterializeResult, type CustomProviderSandbox } from "niceeval/sandbox";

// Providers supply primitive I/O. NiceEval derives content upload, default
// non-zero exit enforcement, and background commands when constructing Sandbox.
declare const provider: CustomProviderSandbox;

defineSandbox({
  name: "public-custom-provider",
  targetPlatform: { _tag: "Linux", os: "linux", arch: "x64", libc: "gnu" },
  create: () => Effect.succeed(provider),
});

const caseSandbox: CustomCaseMaterializeResult["sandbox"] = provider;
void caseSandbox;
