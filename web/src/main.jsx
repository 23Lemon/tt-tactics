import { createRoot } from "react-dom/client"
import "../../app/globals.css"
import "./web-app.css"
import WebApp from "./web-app.jsx"
import { registerWebServiceWorker } from "./pwa.mjs"

createRoot(document.getElementById("root")).render(<WebApp/>)

if (import.meta.env.PROD) {
  void registerWebServiceWorker()
}
