import {StrictMode}                      from 'react';
import {createRoot}                      from 'react-dom/client';
import {registerLocalFirstServiceWorker} from '../../../shared/localFirst/offlineClient.mjs';
import App                               from './App.jsx';

registerLocalFirstServiceWorker('../../localfirst-sw.js', '../../');

createRoot(document.getElementById('root')).render(
    <StrictMode>
        <App />
    </StrictMode>
);
