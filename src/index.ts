/**
 * Server part of the Strata metrics plugin.
 *
 * The metrics live in the TUI part (./tui). This server part exists so the
 * plugin package reports a stable id ("strata.metrics") through the standard
 * plugin registry instead of an empty id.
 */
export default {
  id: "strata.metrics.server",
  async setup() {},
}
