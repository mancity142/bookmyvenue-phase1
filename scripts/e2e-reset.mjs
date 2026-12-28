// Deletes the throwaway PGlite database used by the end-to-end tests, so every
// run starts from the demo seed. Never touches the Neon database or data/pgdata.
import { rmSync } from "node:fs";

rmSync("data/e2e-pgdata", { recursive: true, force: true });
