import constraints from "../tests/fuzz/dst/constraints.json";

export interface GeneratorConstraint {
  constraint: string;
  issue: number;
  reason: string;
}
export async function validateConstraints(
  entries: unknown[],
  issueState: (issue: number) => Promise<string>,
): Promise<void> {
  const names = new Set<string>();
  for (const entry of entries) {
    const item = entry as Partial<GeneratorConstraint>;
    if (
      !item ||
      typeof item.constraint !== "string" ||
      !item.constraint.trim() ||
      !Number.isSafeInteger(item.issue) ||
      item.issue! <= 0 ||
      typeof item.reason !== "string" ||
      !item.reason.trim()
    ) {
      throw new Error("Every DST divergence constraint needs a name, positive GitHub issue number and reason");
    }
    if (names.has(item.constraint)) throw new Error(`Duplicate DST constraint ${item.constraint}`);
    names.add(item.constraint);
    if ((await issueState(item.issue!)) !== "open")
      throw new Error(
        `DST constraint ${item.constraint} tracks closed issue #${item.issue}; remove the constraint and exercise the behavior`,
      );
  }
}
if (import.meta.main) {
  await validateConstraints(constraints, async (issue) => {
    const response = await fetch(`https://api.github.com/repos/crvouga/mockingbird/issues/${issue}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error(`Unable to verify DST constraint issue #${issue}: HTTP ${response.status}`);
    return ((await response.json()) as { state: string }).state;
  });
  console.log(`DST constraint registry verified (${constraints.length} active divergence constraints)`);
}
