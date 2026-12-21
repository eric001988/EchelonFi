import { AccountBalanceBar } from './components/AccountBalanceBar';
import { TopNav } from './components/TopNav';
import { CopyPage } from './pages/CopyPage';
import { FundingPage } from './pages/FundingPage';
import { LoginPage } from './pages/LoginPage';
import { LogsPage } from './pages/LogsPage';
import { ResearchPage } from './pages/ResearchPage';
import { SystemStatusPage } from './pages/SystemStatusPage';
import { WhalesPage } from './pages/WhalesPage';
import { SessionProvider, useSession } from './state/session';

function TerminalWorkspace() {
  const { activeTab } = useSession();

  return (
    <div className="app-shell">
      <TopNav />
      <AccountBalanceBar />
      <main className="main-content">
        {activeTab === 'login' && <LoginPage />}
        {activeTab === 'funding' && <FundingPage />}
        {activeTab === 'whales' && <WhalesPage />}
        {activeTab === 'copy' && <CopyPage />}
        {activeTab === 'research' && <ResearchPage />}
        {activeTab === 'logs' && <LogsPage />}
        {activeTab === 'status' && <SystemStatusPage />}
      </main>
    </div>
  );
}

export function App() {
  return (
    <SessionProvider>
      <TerminalWorkspace />
    </SessionProvider>
  );
}
