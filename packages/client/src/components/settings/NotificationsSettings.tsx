import { NotifConfigTab } from './notifications/NotifConfigTab';
import { NotifRulesTab } from './notifications/NotifRulesTab';
import { NotifHistoryTab } from './notifications/NotifHistoryTab';

/** The Notifications entries in the settings sidebar. */
export type NotificationsTab = 'config' | 'rules' | 'history';

export function NotificationsSettings({ tab = 'config' }: { tab?: NotificationsTab }) {

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-text-primary">Notifications</h2>
        <p className="text-sm text-text-secondary mt-0.5">
          Configure notification channels and build automated alert rules.
        </p>
      </div>

      {tab === 'config'   && <NotifConfigTab />}
      {tab === 'rules'    && <NotifRulesTab />}
      {tab === 'history'  && <NotifHistoryTab />}
    </div>
  );
}
