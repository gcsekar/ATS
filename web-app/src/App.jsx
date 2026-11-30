import React, { useEffect } from 'react';
import {
  Routes,
  Route,
  useLocation
} from 'react-router-dom';

import './css/style.css';

import './charts/ChartjsConfig';

// Import pages
import Dashboard from './pages/Dashboard';
import Requisitions from './pages/Requisitions';
import SlaTargets from './pages/SlaTargets';
import SourcingChannels from './pages/SourcingChannels';
import SourcingFlow from './pages/SourcingFlow';
import RequisitionHistory from './pages/RequisitionHistory';
import LlmPricing from './pages/LlmPricing';
import AgentConfiguration from './pages/AgentConfiguration';

function App() {

  const location = useLocation();

  useEffect(() => {
    document.querySelector('html').style.scrollBehavior = 'auto'
    window.scroll({ top: 0 })
    document.querySelector('html').style.scrollBehavior = ''
  }, [location.pathname]); // triggered on route change

  return (
    <>
      <Routes>
        <Route exact path="/" element={<Dashboard />} />
        <Route path="/sourcing/requisition" element={<Requisitions />} />
        <Route path="/sourcing/flow" element={<SourcingFlow />} />
        <Route path="/history/sourcing/requisition-history" element={<RequisitionHistory />} />
        <Route path="/settings/agents/llm-pricing" element={<LlmPricing />} />
        <Route path="/settings/agents/configuration" element={<AgentConfiguration />} />
        <Route path="/settings/sourcing/sla-targets" element={<SlaTargets />} />
        <Route path="/settings/sourcing/sourcing-channels" element={<SourcingChannels />} />
      </Routes>
    </>
  );
}

export default App;
