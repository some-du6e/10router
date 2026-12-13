import "./mock.js";
import { createRoot } from "react-dom/client";
import { Component, useEffect, useMemo } from "react";
import { usePathname, useRouter } from "./router.jsx";
import useThemeStore from "@/store/themeStore";
import Layout from "@/shared/components/layouts/DashboardLayout";
import Providers from "@/app/(dashboard)/dashboard/providers/page";
import Provider from "@/app/(dashboard)/dashboard/providers/[id]/page";
import Add from "@/app/(dashboard)/dashboard/providers/new/page";
import Account from "@/app/(dashboard)/dashboard/accounts/[id]/page";
import Endpoint from "@/app/(dashboard)/dashboard/endpoint/EndpointPageClient";
import Combos from "@/app/(dashboard)/dashboard/combos/page";
import Quota from "@/app/(dashboard)/dashboard/quota/page";
import Usage from "@/app/(dashboard)/dashboard/usage/page";
import Tools from "@/app/(dashboard)/dashboard/cli-tools/CLIToolsPageClient";
import Profile from "@/app/(dashboard)/dashboard/profile/page";
import Logs from "@/app/(dashboard)/dashboard/console-log/ConsoleLogClient";
import Pools from "@/app/(dashboard)/dashboard/proxy-pools/page";
import Notifications from "@/app/(dashboard)/dashboard/notifications/NotificationChannelsPage";
import Skills from "@/app/(dashboard)/dashboard/skills/page";
import Media from "@/app/(dashboard)/dashboard/media-providers/[kind]/page";
import Web from "@/app/(dashboard)/dashboard/media-providers/web/page";

const pages = {
  providers: Providers, endpoint: Endpoint, combos: Combos, quota: Quota, usage: Usage,
  "cli-tools": Tools, profile: Profile, "console-log": Logs, "proxy-pools": Pools,
  notifications: Notifications, skills: Skills, accounts: Account, "media-providers": Media,
};

class Boundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p>This view needs a running gateway.</p> : this.props.children;
  }
}

function Dashboard() {
  useEffect(() => {
    if (parent === window) return;
    const ready = () => parent.postMessage("10router:ready", "*");
    const respond = event => {
      if (event.source === parent && event.data === "10router:ping") ready();
    };
    window.addEventListener("message", respond);
    ready();
    return () => window.removeEventListener("message", respond);
  }, []);
  const path = usePathname();
  const [, , section = "endpoint", detail] = path.split("/");
  const router = useRouter();
  const params = useMemo(() => Promise.resolve({ id: detail }), [detail]);
  let Page = pages[section];
  if (section === "providers" && detail) Page = detail === "new" ? Add : Provider;
  if (section === "media-providers" && detail === "web") Page = Web;
  return <Layout><Boundary key={path}>
    {Page ? <Page params={params} machineId="demo" /> : <button onClick={router.back}>Back to demo</button>}
  </Boundary></Layout>;
}

useThemeStore.getState().setTheme("dark");
createRoot(document.getElementById("root")).render(<Dashboard />);
