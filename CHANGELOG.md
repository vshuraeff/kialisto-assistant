# Changelog

## 0.2.0 (2026-12-14)

### Added

- `read_sql_table` can draw a grouped PostgreSQL read as a bar chart or a trend (`visualization`), and can join filters with OR (`filter_mode: "any"`).
- Bar charts with two units put the second unit on the right axis.
- `run_sql` accepts an optional `title`.
- Releases are built and published by GitHub Actions from `vX.Y.Z` tags, with SHA-1 and SHA-256 checksums.
- CI runs the tests, builds all platforms, runs the Grafana plugin validator on the package, and checks Go code with govulncheck and gosec.

### Fixed

- SQL panels put a currency unit only on monetary columns, not on counts, ratios or quantities.
- Panel titles no longer fall back to the raw query or selector; a copied query gets a readable title, a written title stays.
- Prometheus instant tables show readable label headers and hide `__name__` and the time column.
- Build with Go 1.27.5 and golang.org/x/net 0.64.0, which fix seven reachable vulnerabilities.

### Lab

- Sample orders get fresh timestamps each time the data stack starts.
- The seed script explains a failed Loki push that can come from low disk space.

## 0.1.0 (2026-12-14)

Initial public release of Kialisto, an AI assistant for self-managed Grafana.
