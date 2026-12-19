import { useState } from 'react';
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import { currentSession } from './api/accounts';
import AccountPage from './pages/AccountPage';
import EditorPage from './pages/EditorPage';
import InvitationsPage from './pages/InvitationsPage';
import SettingsPage from './pages/SettingsPage';

export default function App() {
  return (
    <BrowserRouter>
      <header className="appbar">
        <strong>Audio Performance Generator</strong>
        <nav>
          {/* The /settings route previously existed with nothing linking to it. */}
          <Link to="/">Editor</Link>
          <Link to="/settings">Server</Link>
          {currentSession !== 'disabled' && <Link to="/account">Account</Link>}
        </nav>
      </header>
      <main>
        <PageRoutes />
      </main>
    </BrowserRouter>
  );
}

function PageRoutes() {
  const location = useLocation();
  const [changing, setChanging] = useState(false);
  // Delay even Back navigation until a pending account change has settled.
  // Otherwise its response can clear work just started in the editor.
  return (
    <Routes location={changing ? '/account' : location}>
      <Route path="/account" element={<AccountPage onChanging={setChanging} />} />
      <Route path="/invitations" element={<InvitationsPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/" element={<EditorPage />} />
    </Routes>
  );
}
