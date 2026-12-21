import { Link } from 'react-router-dom';
import { currentSession } from '../api/accounts';
import GenerationPanel from '../components/GenerationPanel';
import Timeline from '../components/Timeline';

export default function EditorPage() {
  return (
    <div>
      {currentSession === 'signed out' ? (
        <p><Link to="/account">Sign in</Link> to access your recordings.</p>
      ) : currentSession !== 'disabled' && currentSession.kind === 'guest' ? (
        <p>Personal generation requires a full account. Open Account to check your invitations.</p>
      ) : <GenerationPanel />}
      <Timeline />
    </div>
  );
}
