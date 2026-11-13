import { createRoot } from "react-dom/client";
import App from "./App";
import AsrsSimulation from "./AsrsSimulation";
import "./styles.css";
const query = new URLSearchParams(window.location.search);
if (query.get("view") === "asrs-data")
  document.title = "Simulation data · Layout Generator";
createRoot(document.getElementById("root")!).render(
  query.get("view") === "asrs-data" ? (
    <main className="main-content asrs-data-shell">
      <AsrsSimulation
        visible
        workspaceId=""
        dataOnly
        initialRunId={query.get("run") || undefined}
      />
    </main>
  ) : (
    <App />
  ),
);
