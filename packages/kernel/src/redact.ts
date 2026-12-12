/**
 * The family's redaction policy, re-exported: the implementation is the copy in `contract/redact/redact.ts`, which
 * `scripts/sync-module.ts` brings from the Patrol repository (`redactContract`), and this module is where the packages of
 * this repository import it from. Nothing here knows a pattern of its own.
 */
export {
  holdsSecret,
  knownForms,
  maskKnown,
  REDACTED,
  redactText,
  redactValue,
  SECRET_SHAPES,
  type SecretShape,
} from "../../../contract/redact/redact.ts";
