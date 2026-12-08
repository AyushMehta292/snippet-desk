import { DevicesPanel } from "@/components/devices-panel";
import { SettingsForm } from "@/components/settings-form";

export default function SettingsPage() {
  return (
    <>
      <SettingsForm />
      <div className="settings-devices">
        <DevicesPanel />
      </div>
    </>
  );
}
