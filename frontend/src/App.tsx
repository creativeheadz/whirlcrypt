import { Routes, Route, Link } from 'react-router-dom'
import Layout from './components/Layout'
import Upload from './components/Upload'
import Download from './components/Download'
import Admin from './components/Admin'

const NotFound = () => (
  <div className="max-w-2xl mx-auto space-y-8">
    <header className="space-y-3">
      <div className="folio">§ 404 · Not found</div>
      <h1 className="display">Nothing at this address.</h1>
      <p className="text-ink-soft" style={{ fontSize: 13, lineHeight: 1.65 }}>
        The page you followed does not exist. If you were looking for a shared file,
        double-check that the full link — including the fragment after <code>#</code> — was copied.
      </p>
    </header>
    <div>
      <Link to="/" className="btn btn-primary" style={{ borderBottom: 'none' }}>
        Return to upload
      </Link>
    </div>
  </div>
)

function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Upload />} />
        <Route path="/download/:id" element={<Download />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Layout>
  )
}

export default App