import type { AssertionStopError } from "./api.ts";

/**
 * The Promise `.require()` and `t.group()` hand to author code. It knows whether anything took its
 * outcome, and it never reaches Node as an unhandled rejection: the Attempt settles the ones the
 * author left behind, so a missing `await` cannot end the whole process.
 */
export class AuthorPromise<Value> extends Promise<Value> {
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  /** Set by `await`, `return`, `Promise.all` and `.then()`; each of them calls `then`. */
  consumed = false;

  static track<Value>(source: Promise<Value>): AuthorPromise<Value> {
    const promise = new AuthorPromise<Value>((resolve, reject) => {
      source.then(resolve, reject);
    });
    promise.settled().catch(() => undefined);
    return promise;
  }

  /** The same outcome for the runtime, without counting as the author taking it. */
  settled(): Promise<Value> {
    return super.then();
  }

  override then<Fulfilled = Value, Rejected = never>(
    onFulfilled?: ((value: Value) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onRejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): Promise<Fulfilled | Rejected> {
    this.consumed = true;
    return super.then(onFulfilled, onRejected);
  }
}

/** What the author left without `await` when `test(t)` ended. */
export interface UnawaitedControls {
  /** One message per missing `await`, each naming its source line. */
  readonly messages: readonly string[];
  /** An unmet `.require()` nobody waited for. */
  readonly stop: AssertionStopError | undefined;
  /** An author error thrown inside a group nobody waited for. */
  readonly failure: { readonly error: unknown } | undefined;
}
