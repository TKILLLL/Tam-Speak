import React, { Suspense, lazy } from 'react';
import { Header } from './Header';
import { Sidebar } from './Sidebar';
import { MobileNavBar } from './MobileNavBar';
import { VoiceStage } from '../voice-stage/VoiceStage';
import { RightControlPanel } from '../right-panel/RightControlPanel';
import { AuthModal } from '../auth/AuthModal';
import { AdminRouteGuard } from '../auth/AdminRouteGuard';
import { useTamSpeakStore } from '../../store';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { SlidersHorizontal, AlertTriangle, AlertCircle, RefreshCw, PanelRightOpen, Loader2 } from 'lucide-react';

// Code Splitting (Lazy-load heavy secondary modules to achieve < 0.5s initial bundle load)
const SpeakingAIView = lazy(() => import('../views/SpeakingAIView').then((m) => ({ default: m.SpeakingAIView })));
const SettingsView = lazy(() => import('../views/SettingsView').then((m) => ({ default: m.SettingsView })));
const RawDataStudioView = lazy(() => import('../views/RawDataStudioView').then((m) => ({ default: m.RawDataStudioView })));
const ProgressDashboardView = lazy(() => import('../views/ProgressDashboardView').then((m) => ({ default: m.ProgressDashboardView })));
const PronunciationLabView = lazy(() => import('../views/PronunciationLabView').then((m) => ({ default: m.PronunciationLabView })));
const ProfileView = lazy(() => import('../views/ProfileView').then((m) => ({ default: m.ProfileView })));
const OnboardingWizardView = lazy(() => import('../views/OnboardingWizardView').then((m) => ({ default: m.OnboardingWizardView })));

const ViewLoadingFallback: React.FC = () => (
  <div className="flex-1 flex flex-col items-center justify-center p-8 text-slate-400">
    <Loader2 className="w-7 h-7 text-teal-600 animate-spin mb-3" />
    <span className="text-xs font-medium text-slate-500">Đang chuẩn bị giao diện...</span>
  </div>
);

export const MainLayout: React.FC = React.memo(() => {
  const currentView = useTamSpeakStore((s) => s.currentView);
  const hasUser = useTamSpeakStore((s) => Boolean(s.user));
  const authReady = useTamSpeakStore((s) => s.authReady);
  const authRequired = useTamSpeakStore((s) => s.authRequired);
  const hasCompletedOnboarding = useTamSpeakStore((s) => s.hasCompletedOnboarding);
  const rightPanelCollapsed = useTamSpeakStore((s) => s.rightPanelCollapsed);
  const setRightPanelCollapsed = useTamSpeakStore((s) => s.setRightPanelCollapsed);
  const dialogueTurnCount = useTamSpeakStore((s) => s.dialogueTurns.length);
  const setRightPanelOpenMobile = useTamSpeakStore((s) => s.setRightPanelOpenMobile);
  const penaltyToastMessage = useTamSpeakStore((s) => s.penaltyToastMessage);
  const revealWarningModalOpen = useTamSpeakStore((s) => s.revealWarningModalOpen);
  const closeRevealWarningModal = useTamSpeakStore((s) => s.closeRevealWarningModal);
  const revealTurn = useTamSpeakStore((s) => s.revealTurn);
  const setHasShownRevealWarningInSession = useTamSpeakStore((s) => s.setHasShownRevealWarningInSession);
  const showPenaltyToast = useTamSpeakStore((s) => s.showPenaltyToast);
  const topicChangeWarningModalOpen = useTamSpeakStore((s) => s.topicChangeWarningModalOpen);
  const closeTopicChangeWarningModal = useTamSpeakStore((s) => s.closeTopicChangeWarningModal);
  const confirmTopicSwitch = useTamSpeakStore((s) => s.confirmTopicSwitch);

  const handleConfirmReveal = () => {
    const pendingRevealTurnId = useTamSpeakStore.getState().pendingRevealTurnId;
    if (pendingRevealTurnId) {
      setHasShownRevealWarningInSession(true);
      revealTurn(pendingRevealTurnId);
      showPenaltyToast('-0.5 điểm phản xạ do mở xem transcript');
    }
    closeRevealWarningModal();
  };

  const handleConfirmTopicChange = () => {
    const pendingTopicSwitch = useTamSpeakStore.getState().pendingTopicSwitch;
    if (pendingTopicSwitch) {
      pendingTopicSwitch();
    } else {
      confirmTopicSwitch();
    }
    closeTopicChangeWarningModal();
  };

  const isConversationView =
    currentView === 'conversation' ||
    currentView === 'ielts' ||
    currentView === 'scratchpad' ||
    currentView === 'vocab_bank';

  const renderCurrentView = () => {
    if (!authReady) return <ViewLoadingFallback />;
    if (authRequired && !hasUser) {
      return <div className="flex-1 flex items-center justify-center text-sm text-slate-500">Đăng nhập để tiếp tục sử dụng TamSpeak.</div>;
    }
    if (hasUser && !hasCompletedOnboarding) {
      return (
        <ErrorBoundary fallbackTitle="Không thể tải hướng dẫn bắt đầu">
          <Suspense fallback={<ViewLoadingFallback />}>
            <OnboardingWizardView />
          </Suspense>
        </ErrorBoundary>
      );
    }

    switch (currentView) {
      case 'speaking_ai':
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Speaking AI (Alex Companion)">
            <Suspense fallback={<ViewLoadingFallback />}>
              <SpeakingAIView />
            </Suspense>
          </ErrorBoundary>
        );
      case 'conversation':
      case 'ielts':
      case 'scratchpad':
      case 'vocab_bank':
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Phòng luyện nói (Voice Stage)">
            <VoiceStage />
          </ErrorBoundary>
        );
      case 'pronunciation':
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Phòng phát âm (Pronunciation Lab)">
            <Suspense fallback={<ViewLoadingFallback />}>
              <PronunciationLabView />
            </Suspense>
          </ErrorBoundary>
        );
      case 'settings':
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Cài đặt">
            <Suspense fallback={<ViewLoadingFallback />}>
              <SettingsView />
            </Suspense>
          </ErrorBoundary>
        );
      case 'raw_data':
        return (
          <AdminRouteGuard>
            <ErrorBoundary fallbackTitle="Lỗi kết xuất Raw Data Studio">
              <Suspense fallback={<ViewLoadingFallback />}>
                <RawDataStudioView />
              </Suspense>
            </ErrorBoundary>
          </AdminRouteGuard>
        );
      case 'progress':
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Biểu đồ tiến độ">
            <Suspense fallback={<ViewLoadingFallback />}>
              <ProgressDashboardView />
            </Suspense>
          </ErrorBoundary>
        );
      case 'profile':
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Hồ sơ người dùng">
            <Suspense fallback={<ViewLoadingFallback />}>
              <ProfileView />
            </Suspense>
          </ErrorBoundary>
        );
      default:
        return (
          <ErrorBoundary fallbackTitle="Lỗi kết xuất Phòng luyện nói">
            <VoiceStage />
          </ErrorBoundary>
        );
    }
  };

  return (
    <div className="h-[100dvh] w-screen overflow-hidden flex bg-slate-50 font-sans text-slate-900 antialiased">
      {/* Left Column: Fixed Navigation Sidebar */}
      <Sidebar />

      {/* Right Column: Main Application Shell Wrapper */}
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden relative">
        {/* Topbar: Fixed Header */}
        <Header />

        {/* Content Workspace: Scoped Scrolling per view */}
        <div className="flex-1 flex overflow-hidden min-h-0 relative">
          {/* Center Column: Main Active View */}
          <main className="flex-1 flex flex-col overflow-hidden relative min-h-0 min-w-0 pb-16 lg:pb-0">
            {renderCurrentView()}

            {/* Floating Mobile Panel Toggle Button (Only in conversation practice) */}
            {isConversationView && (
              <button
                type="button"
                onClick={() => setRightPanelOpenMobile(true)}
                className="lg:hidden absolute top-2 right-2.5 z-20 flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] bg-teal-600 text-white rounded-full shadow-lg hover:bg-teal-700 active-press transition-all border border-teal-500"
                title="Mở Bảng điều khiển & Q&A"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span className="font-bold">Controls & Q&A</span>
                {dialogueTurnCount > 0 && (
                  <span className="w-4 h-4 rounded-full bg-white text-teal-700 text-[10px] font-black flex items-center justify-center">
                    {dialogueTurnCount}
                  </span>
                )}
              </button>
            )}
          </main>

          {/* Right Column: Contextual Floating Panel (Single Responsive Instance) */}
          {(hasCompletedOnboarding || !hasUser) && isConversationView && (
            <div
              className={
                rightPanelCollapsed
                  ? 'lg:hidden'
                  : 'lg:p-4 lg:pl-0 lg:block lg:h-full lg:overflow-hidden'
              }
            >
              <ErrorBoundary fallbackTitle="Lỗi kết xuất Bảng điều khiển">
                <RightControlPanel />
              </ErrorBoundary>
            </div>
          )}

          {/* Floating Expand Button for Right Panel when Collapsed (Desktop) */}
          {isConversationView && rightPanelCollapsed && (
            <button
              onClick={() => setRightPanelCollapsed(false)}
              title="Mở bảng điều khiển"
              className="hidden lg:flex fixed top-20 right-6 z-30 items-center gap-2 px-3.5 py-2 bg-white/95 hover:bg-white text-slate-700 rounded-2xl shadow-md border border-slate-200 backdrop-blur-md transition-all hover:scale-105 active:scale-95"
            >
              <PanelRightOpen className="w-4 h-4 text-teal-600" />
              <span className="text-xs font-bold text-slate-700">Mở bảng điều khiển</span>
              {dialogueTurnCount > 0 && (
                <span className="w-5 h-5 rounded-full bg-teal-600 text-white text-[10px] font-bold flex items-center justify-center">
                  {dialogueTurnCount}
                </span>
              )}
            </button>
          )}
        </div>

        {/* Mobile Persistent Bottom Navigation Bar */}
        <MobileNavBar />
      </div>

      {/* Global Auth Modal */}
      <AuthModal />

      {/* Global Penalty Toast Notification */}
      {penaltyToastMessage && (
        <div className="fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-2xl bg-slate-900/90 text-white text-xs font-semibold shadow-xl flex items-center gap-2 border border-slate-700 backdrop-blur-md animate-in slide-in-from-bottom-3">
          <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>{penaltyToastMessage}</span>
        </div>
      )}

      {/* 1-Time Session Reveal Warning Modal */}
      {revealWarningModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl border border-slate-200 space-y-4 animate-in zoom-in-95">
            <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto border border-amber-200">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="text-sm font-bold text-slate-900">
                Cảnh báo giảm điểm phản xạ
              </h3>
              <p className="text-xs text-slate-500 leading-relaxed">
                Việc mở xem văn bản của AI sẽ làm giảm điểm kỹ năng Nghe & Phản xạ <span className="font-bold text-rose-600">(-0.5 điểm)</span> trong phiên luyện tập này. Bạn có chắc chắn muốn xem?
              </p>
              <p className="text-[10px] text-slate-400 pt-1 italic">
                (Thông báo này sẽ không nhắc lại trong phiên hiện tại)
              </p>
            </div>
            <div className="flex items-center gap-2 pt-2">
              <button
                onClick={closeRevealWarningModal}
                className="flex-1 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
              >
                Hủy
              </button>
              <button
                onClick={handleConfirmReveal}
                className="flex-1 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold shadow-xs transition-colors"
              >
                Đồng ý xem
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Topic Switch Confirmation Modal */}
      {topicChangeWarningModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-3xl p-6 max-w-md w-full shadow-2xl border border-slate-200 space-y-4 animate-in zoom-in-95">
            <div className="w-12 h-12 rounded-2xl bg-teal-50 text-teal-600 flex items-center justify-center mx-auto border border-teal-200">
              <RefreshCw className="w-6 h-6" />
            </div>
            <div className="text-center space-y-1.5">
              <h3 className="text-sm font-bold text-slate-900">
                Chuyển chủ đề / IELTS Part mới
              </h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Toàn bộ lịch sử trò chuyện và điểm số của phiên hiện tại sẽ được làm mới để bắt đầu phiên mới.
              </p>
              <div className="p-2.5 bg-emerald-50 text-emerald-800 text-[11px] rounded-xl border border-emerald-100 font-medium text-left">
                <span className="font-bold">Lưu ý:</span> Toàn bộ các từ và câu bạn phát âm sai trong chủ đề này đã được lưu an toàn vào mục <span className="font-bold underline">Pronunciation & IPA Lab</span>.
              </div>
            </div>
            <div className="flex items-center gap-2 pt-2">
              <button
                onClick={closeTopicChangeWarningModal}
                className="flex-1 py-2.5 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
              >
                Hủy bỏ
              </button>
              <button
                onClick={handleConfirmTopicChange}
                className="flex-1 py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold shadow-xs transition-colors"
              >
                Xác nhận chuyển
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
