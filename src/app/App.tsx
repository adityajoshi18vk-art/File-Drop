import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { HomePage } from '../pages/HomePage';
import { ReceiveWaitingPage } from '../pages/ReceiveWaitingPage';
import { ReceiveReceivedPage } from '../pages/ReceiveReceivedPage';
import { SendComposePage } from '../pages/SendComposePage';
import { SendSendingPage } from '../pages/SendSendingPage';
import { SendCodePage } from '../pages/SendCodePage';
import { CollectCodePage } from '../pages/CollectCodePage';
import { FinishedPage } from '../pages/FinishedPage';
import { ErrorPage } from '../pages/ErrorPage';
import { PrivacyPage } from '../pages/PrivacyPage';
import { StatePreviewPage } from '../pages/StatePreviewPage';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/receive" element={<ReceiveWaitingPage connectionState="waiting" />} />
        <Route
          path="/receive/connected"
          element={<ReceiveWaitingPage connectionState="connected" previewMode />}
        />
        <Route path="/receive/received" element={<ReceiveReceivedPage />} />
        <Route path="/send" element={<SendComposePage />} />
        <Route path="/send/code" element={<SendCodePage />} />
        <Route path="/send/sending" element={<SendSendingPage />} />
        <Route path="/collect" element={<CollectCodePage />} />
        <Route path="/finished" element={<FinishedPage />} />
        <Route path="/error" element={<ErrorPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/states" element={<StatePreviewPage />} />
        <Route path="*" element={<HomePage />} />
      </Routes>
    </BrowserRouter>
  );
}
