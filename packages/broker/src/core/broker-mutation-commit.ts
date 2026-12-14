// The commit hook shared by the broker's extracted mutation modules (#2620
// step 6a). InMemoryA2ABroker passes its commitMutation into each module's
// context; a context without the hook runs the mutation directly. Six
// modules (claim, completion, execution, policy-approval) carried an
// identical private copy of this function; their context interfaces keep
// declaring the optional member, which this parameter type matches.

/** The optional commit hook of a mutation context. */
export interface MutationCommitContext {
  commitMutation?<T>(fn: () => T): T;
}

/** Run `fn` through the context's commit hook when it has one, else directly. */
export function commitMutation<T>(context: MutationCommitContext, fn: () => T): T {
  return context.commitMutation ? context.commitMutation(fn) : fn();
}
