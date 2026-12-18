import { Suspense, lazy } from "react"
import { createRoot } from "react-dom/client"
import "../../app/globals.css"
import WebApp from "./web-app.jsx"
import "./web-app.css"
import { registerWebServiceWorker } from "./pwa.mjs"

const AdminPage = lazy(() => import("./admin-page.jsx"))

function isAdminPath(pathname = globalThis.location?.pathname ?? "/") {
  return pathname === "/admin" || pathname.startsWith("/admin/")
}

const onAdminRoute = isAdminPath()

createRoot(document.getElementById("root")).render(
  onAdminRoute ? (
    <Suspense fallback={<div className="web-boot" role="status">正在加载私有管理入口…</div>}>
      <AdminPage/>
    </Suspense>
  ) : (
    <WebApp/>
  ),
)

if (import.meta.env.PROD && !onAdminRoute) {
  void registerWebServiceWorker()
}
