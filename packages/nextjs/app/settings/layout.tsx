import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Settings",
  description: "Manage your KairosSwap account settings and token approvals.",
});

const SettingsLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default SettingsLayout;
