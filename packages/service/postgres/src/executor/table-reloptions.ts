import type { RelOption } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import { mergeIndexOptions } from "./index-reloptions.ts";

const BOOLEAN_OPTIONS = new Set([
  "autovacuum_enabled",
  "user_catalog_table",
  "vacuum_truncate",
  "vacuum_index_cleanup",
]);
const INTEGER_OPTIONS: Record<string, readonly [number, number]> = {
  fillfactor: [10, 100],
  toast_tuple_target: [128, 8160],
  parallel_workers: [0, 1024],
  autovacuum_vacuum_threshold: [-1, 2147483647],
  autovacuum_vacuum_insert_threshold: [-1, 2147483647],
  autovacuum_analyze_threshold: [-1, 2147483647],
  autovacuum_vacuum_cost_delay: [-1, 100],
  autovacuum_vacuum_cost_limit: [-1, 10000],
  autovacuum_freeze_min_age: [0, 1000000000],
  autovacuum_freeze_max_age: [100000, 2000000000],
  autovacuum_freeze_table_age: [0, 2000000000],
  autovacuum_multixact_freeze_min_age: [0, 1000000000],
  autovacuum_multixact_freeze_max_age: [10000, 2000000000],
  autovacuum_multixact_freeze_table_age: [0, 2000000000],
  log_autovacuum_min_duration: [-1, 2147483647],
};
const FLOAT_OPTIONS: Record<string, readonly [number, number]> = {
  autovacuum_vacuum_scale_factor: [0, 100],
  autovacuum_vacuum_insert_scale_factor: [0, 100],
  autovacuum_analyze_scale_factor: [0, 100],
  autovacuum_vacuum_max_threshold: [-1, 2147483647],
  autovacuum_vacuum_cost_delay: [-1, 100],
  vacuum_max_eager_freeze_failure_rate: [0, 1],
};

/** Heap storage options affect catalog metadata, not the in-memory physical layout. */
export function tableOptions(
  current: Array<{ name: string; value: string }>,
  changes: readonly RelOption[],
  reset: boolean,
): Array<{ name: string; value: string }> {
  const seen = new Set<string>();
  for (const option of changes) {
    const name = option.name;
    if (option.namespace !== undefined && option.namespace !== "toast")
      throw pgError("invalid_parameter_value", `unrecognized parameter namespace "${option.namespace}"`, "22023");
    // TOAST parameters belong to the separate toast relation, which this engine does not materialize.
    if (option.namespace === "toast")
      throw pgError("feature_not_supported", "TOAST table storage parameters are not supported", "0A000");
    if (seen.has(name))
      throw pgError("invalid_parameter_value", `parameter "${name}" specified more than once`, "22023");
    seen.add(name);
    if (reset) {
      if (option.value !== null) throw pgError("syntax", "RESET must not include values for parameters", "42601");
      continue;
    }
    const value = option.value ?? "true";
    const invalid = () => pgError("invalid_parameter_value", `invalid value for option "${name}": ${value}`, "22023");
    if (BOOLEAN_OPTIONS.has(name)) {
      if (name === "vacuum_index_cleanup" && value.toLowerCase() === "auto") continue;
      if (!/^(true|false|yes|no|on|off|1|0|t|f|y|n)$/i.test(value)) throw invalid();
    } else if (INTEGER_OPTIONS[name] || FLOAT_OPTIONS[name]) {
      const bounds = FLOAT_OPTIONS[name] ?? INTEGER_OPTIONS[name]!;
      const n = Number(value);
      if (!value.trim() || !Number.isFinite(n)) throw invalid();
      if (n < bounds[0] || n > bounds[1])
        throw pgError("invalid_parameter_value", `value ${value} out of bounds for option "${name}"`, "22023");
    } else throw pgError("invalid_parameter_value", `unrecognized parameter "${name}"`, "22023");
  }
  return mergeIndexOptions(current, changes, reset);
}
