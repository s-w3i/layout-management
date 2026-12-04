# Centralized DRAM runtime

Imported from the DRAM project at `e159d86f13572003d52c7cd35c4c02b4d2c28da0`.
The planner's C++ sources and the Warehouse 53 station-bays profile are
unchanged. The runner is scoped to centralized DRAM with real-time ARGoS.
The React UI and the run API live in the parent application.

The imported LSMART and rpclib license files are under
`vendor/lsmart/LICENSE.txt` and `client/externalDependencies/rpclib/LICENSE.md`.
`warehouse/PORT_SOURCES.json` records the upstream LSMART import. Its source
paths are provenance records and are not used at runtime.
