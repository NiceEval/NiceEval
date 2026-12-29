/** Only roots define the Attempt clock. Children can overlap and inherit their root's lifecycle. */
export function isAttemptExecutionRoot(activity: {
  readonly parentActivityId: string | null;
  readonly phase: string;
  readonly label: string;
}): boolean {
  // The durable teardown phase also groups the pre-verdict workspace diff.
  return (
    activity.parentActivityId === null && (activity.phase !== "attempt.teardown" || activity.label === "workspace.diff")
  );
}
