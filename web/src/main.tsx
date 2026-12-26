import "@fontsource-variable/bricolage-grotesque/wght.css";
import "@fontsource-variable/figtree/wght.css";
import "./style.css";
import { lazy, StrictMode, Suspense, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes, useLocation } from "react-router";
import { AuthProvider, Header, Loading, Page, ToastProvider } from "./ui.tsx";
import { EventPage } from "./pages/event.tsx";
import { Home } from "./pages/home.tsx";
import { Hub } from "./pages/hub.tsx";
import { Invoice } from "./pages/invoice.tsx";

// Attendees never download the organiser's half of the app.
const Studio = lazy(() => import("./studio/index.tsx"));
const Sign = lazy(() => import("./pages/sign.tsx"));

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider><ToastProvider>
        <ScrollToTop />
        <Header />
        <Suspense fallback={<Page><Loading error={null} /></Page>}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/e/:slug" element={<EventPage />} />
            <Route path="/t/:token" element={<Hub />} />
            <Route path="/t/:token/invoice" element={<Invoice />} />
            <Route path="/login" element={<Sign mode="login" />} />
            <Route path="/signup" element={<Sign mode="signup" />} />
            <Route path="/studio/*" element={<Studio />} />
            <Route path="*" element={<Page><h1>Page not found</h1><p>The address may be mistyped, or the page may have moved.</p><Link className="btn" to="/">Browse events</Link></Page>} />
          </Routes>
        </Suspense>
      </ToastProvider></AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
if ("serviceWorker" in navigator && import.meta.env.PROD) navigator.serviceWorker.register("/sw.js").catch(() => {});
