import { createRoot } from "react-dom/client"
import "../app/globals.css"
import RallyWorkbench from "../app/rally/rally-workbench.jsx"
import { createDraftStorage } from "../app/rally/draft-storage.mjs"
import { createDefaultNotebookPreference, resolvePagesStartupScope } from "../app/rally/startup-preference.mjs"
import * as routines from "./storage.mjs"

const draftStore = createDraftStorage(() => window.localStorage, () => window.location.pathname)
const startupPreference = createDefaultNotebookPreference(
  () => window.localStorage,
  () => resolvePagesStartupScope(window.location),
)
createRoot(document.getElementById("root")).render(
  <RallyWorkbench routines={routines} draftStore={draftStore} startupPreference={startupPreference}/>,
)
