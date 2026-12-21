import { useEffect, useState } from 'react';
import { BrowserRouter, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { currentSession } from './api/accounts';
import { startAutosave } from './api/autosave';
import { useLiveProject } from './hooks/useLiveProject';
import { hasLocalEdits, verifiedDownloads } from './api/library';
import ProjectsPage from './pages/ProjectsPage';
import AccountPage from './pages/AccountPage';
import EditorPage from './pages/EditorPage';
import InvitationsPage from './pages/InvitationsPage';
import SettingsPage from './pages/SettingsPage';

export default function App() {
  useEffect(startAutosave, []);
  useEffect(() => {
    function warn(event: BeforeUnloadEvent) {
      if (typeof currentSession === 'object' && hasLocalEdits()) event.preventDefault();
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  return (
    <BrowserRouter>
      <header className="appbar">
        <strong>Audio Performance Generator</strong>
        <nav>
          <NavLink to="/">Editor</NavLink>
          {currentSession !== 'disabled' && <NavLink to="/projects">Projects</NavLink>}
          <NavLink to="/settings">Server</NavLink>
          {currentSession !== 'disabled' && <NavLink to="/account">Account</NavLink>}
        </nav>
      </header>
      <main>
        <PageRoutes />
      </main>
    </BrowserRouter>
  );
}

function ProjectsRoute() {
  const [downloaded, setDownloaded] = useState<ReadonlySet<string>>();
  useEffect(() => {
    if (typeof currentSession !== 'object') return;
    let active = true;
    void verifiedDownloads(currentSession.id).then(ids => { if (active) setDownloaded(ids); });
    return () => { active = false; };
  }, []);
  return <ProjectsPage downloaded={downloaded} />;
}

function PageRoutes() {
  const location = useLocation();
  const [changing, setChanging] = useState(false);
  const reconnecting = useLiveProject(!changing && location.pathname === '/');
  // Delay even Back navigation until a pending account change has settled.
  // Otherwise its response can clear work just started in the editor.
  return (
    <Routes location={changing ? '/account' : location}>
      <Route path="/account" element={<AccountPage onChanging={setChanging} />} />
      <Route path="/invitations" element={<InvitationsPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/projects" element={<ProjectsRoute />} />
      <Route path="/" element={<EditorPage reconnecting={reconnecting} />} />
    </Routes>
  );
}
