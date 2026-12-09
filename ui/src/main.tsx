import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installClientErrorRing } from "./diagnostics.ts";
import "./index.css";

// the last client errors and warnings for the bug report (src/diagnostics.ts); what the console prints is unchanged
installClientErrorRing();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
