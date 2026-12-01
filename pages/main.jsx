import { createRoot } from "react-dom/client"
import Workbench from "./rally-workbench.jsx"
import "../app/globals.css"
import "./notebook.css"

createRoot(document.getElementById("root")).render(
  <Workbench />,
)
