import React, { useState, useEffect, useMemo } from 'react';
import {
  Flame,
  Clock,
  Target,
  Award,
  Play,
  Info,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  LineChart,
  Line,
  CartesianGrid,
} from 'recharts';
import { useTamSpeakStore } from '../../store';
import { container } from '../../../di/DIContainer';
import { PracticeSession } from '../../../domain/entities/PracticeSession';
import { AggregatedUserStats } from '../../../domain/interfaces/ISessionRepository';

export interface WeeklyMinuteBucket {
  day: string;
  dateKey: string;
  minutes: number;
}

function toLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function computeWeeklyPracticeMinutes(
  sessions: ReadonlyArray<{ createdAt: Date | string; durationSeconds: number }>,
  now: Date = new Date()
): WeeklyMinuteBucket[] {
  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const buckets: WeeklyMinuteBucket[] = [];
  const bucketByDateKey = new Map<string, WeeklyMinuteBucket>();

  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(startOfToday);
    d.setDate(startOfToday.getDate() - offset);
    const dateKey = toLocalDateKey(d);
    const bucket: WeeklyMinuteBucket = {
      day: dayLabels[d.getDay()]!,
      dateKey,
      minutes: 0,
    };
    buckets.push(bucket);
    bucketByDateKey.set(dateKey, bucket);
  }

  for (const s of sessions) {
    const sessionDate = s.createdAt instanceof Date ? s.createdAt : new Date(s.createdAt);
    if (Number.isNaN(sessionDate.getTime())) continue;
    const key = toLocalDateKey(sessionDate);
    const targetBucket = bucketByDateKey.get(key);
    if (targetBucket && s.durationSeconds > 0) {
      targetBucket.minutes += Math.max(1, Math.round(s.durationSeconds / 60));
    }
  }

  return buckets;
}

export const ProgressDashboardView: React.FC = () => {
  const user = useTamSpeakStore((s) => s.user);
  const activeSessionId = useTamSpeakStore((s) => s.activeSession?.id);
  const setCurrentView = useTamSpeakStore((s) => s.setCurrentView);
  const userId = user?.id || 'guest-user';

  const [sessions, setSessions] = useState<PracticeSession[]>([]);
  const [stats, setStats] = useState<AggregatedUserStats | null>(null);

  useEffect(() => {
    let isMounted = true;
    const loadStats = async () => {
      try {
        const [recentSessions, userStats] = await Promise.all([
          container.sessionRepository.findRecentByUserId(userId, 30),
          container.sessionRepository.getAggregatedStats(userId),
        ]);
        if (isMounted) {
          setSessions(recentSessions);
          setStats(userStats);
        }
      } catch (err) {
        console.warn('Failed to load session progress:', err);
      }
    };

    loadStats();
    return () => {
      isMounted = false;
    };
  }, [userId, activeSessionId]);

  // Compute real rolling 7-calendar-day data without overlapping weekday double-counts
  const weeklyData = useMemo(() => computeWeeklyPracticeMinutes(sessions), [sessions]);

  // Compute 100% Real Band Progression
  const scoredSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.overallScore !== null)
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
    [sessions]
  );

  const progressionData = useMemo(
    () =>
      scoredSessions.slice(-8).map((s, idx) => ({
        session: `S${idx + 1}`,
        overall: s.overallScore ? Number(s.overallScore.getValue().toFixed(1)) : 0,
        pronunciation: s.pronunciationScore ? Number(s.pronunciationScore.getValue().toFixed(1)) : 0,
        fluency: s.fluencyScore ? Number(s.fluencyScore.getValue().toFixed(1)) : 0,
      })),
    [scoredSessions]
  );

  const computedSessionMinutes = useMemo(
    () =>
      sessions.reduce(
        (acc, s) => acc + (s.durationSeconds > 0 ? Math.max(1, Math.round(s.durationSeconds / 60)) : 0),
        0
      ),
    [sessions]
  );
  const totalMinutes = Math.max(
    user?.totalPracticeMinutes ?? 0,
    stats?.totalDurationMinutes ?? 0,
    computedSessionMinutes
  );

  const averageBandDisplay = stats?.averageOverallBand
    ? stats.averageOverallBand.getValue().toFixed(1)
    : scoredSessions.length > 0
    ? (
        scoredSessions.reduce((sum, s) => sum + s.overallScore!.getValue(), 0) / scoredSessions.length
      ).toFixed(1)
    : 'Chưa đánh giá';

  return (
    <div className="flex-1 p-3.5 sm:p-6 md:p-8 overflow-y-auto bg-slate-50 select-none pb-safe">
      <div className="max-w-4xl mx-auto space-y-4 sm:space-y-6">
        <div>
          <h2 className="text-lg sm:text-xl font-extrabold text-slate-900 tracking-tight">
            Speaking Progress & Roadmap
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Track your IELTS band evolution, acoustic speech fluency trajectory, and daily practice streak.
          </p>
        </div>

        {/* 4 Stat Metric Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3 text-xs">
          <div className="p-3.5 sm:p-4 rounded-2xl sm:rounded-3xl border border-slate-200 bg-white shadow-2xs">
            <div className="flex items-center gap-1.5 sm:gap-2 text-orange-600 mb-1">
              <Flame className="w-4 h-4 fill-orange-500" />
              <span className="font-bold text-[11px] sm:text-xs">Practice Streak</span>
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {user?.streakDays || (sessions.length > 0 ? 1 : 0)} Days
            </div>
            <span className="text-[10px] text-slate-400">Keep practicing daily</span>
          </div>

          <div className="p-3.5 sm:p-4 rounded-2xl sm:rounded-3xl border border-slate-200 bg-white shadow-2xs">
            <div className="flex items-center gap-1.5 sm:gap-2 text-teal-600 mb-1">
              <Clock className="w-4 h-4" />
              <span className="font-bold text-[11px] sm:text-xs">Total Time</span>
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {totalMinutes} <span className="text-xs font-normal text-slate-500">mins</span>
            </div>
            <span className="text-[10px] text-slate-400">Recorded active speech</span>
          </div>

          <div className="p-3.5 sm:p-4 rounded-2xl sm:rounded-3xl border border-slate-200 bg-white shadow-2xs">
            <div className="flex items-center gap-1.5 sm:gap-2 text-cyan-600 mb-1">
              <Award className="w-4 h-4" />
              <span className="font-bold text-[11px] sm:text-xs">Average Band</span>
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {averageBandDisplay}
            </div>
            <span className="text-[10px] text-slate-400">IELTS Composite</span>
          </div>

          <div className="p-3.5 sm:p-4 rounded-2xl sm:rounded-3xl border border-slate-200 bg-white shadow-2xs">
            <div className="flex items-center gap-1.5 sm:gap-2 text-purple-600 mb-1">
              <Target className="w-4 h-4" />
              <span className="font-bold text-[11px] sm:text-xs">Target Band</span>
            </div>
            <div className="text-xl sm:text-2xl font-black text-slate-900">
              {user?.targetBand || 7.5} <span className="text-xs font-normal text-slate-500">IELTS</span>
            </div>
            <span className="text-[10px] text-teal-600 font-semibold">Target Goal</span>
          </div>
        </div>

        {/* Diagnostic Placement Test Card */}
        <div className="p-4 sm:p-5 rounded-2xl sm:rounded-3xl bg-gradient-to-r from-teal-600 to-cyan-600 text-white shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <span className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-teal-100">
              Diagnostic Placement Test
            </span>
            <h3 className="text-sm sm:text-base font-bold">Assess Your True Speaking Band in 3 Minutes</h3>
            <p className="text-xs text-teal-100 max-w-lg leading-relaxed">
              Read 3 phonetically balanced sentences and speak on 2 quick prompts to generate your benchmark CEFR level.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setCurrentView('conversation')}
            className="py-2 sm:py-2.5 px-4 sm:px-5 rounded-2xl bg-white hover:bg-teal-50 text-teal-900 font-bold text-xs shadow-xs active-press transition-all flex items-center justify-center gap-1.5 shrink-0 self-start sm:self-auto"
          >
            <Play className="w-3.5 h-3.5 fill-teal-900" />
            <span>Start Practice</span>
          </button>
        </div>

        {/* Charts Row: Recharts Line + Bar */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Progression Line Chart */}
          <div className="p-4 rounded-3xl border border-slate-200 bg-white shadow-2xs space-y-3 min-w-0">
            <div>
              <h4 className="font-bold text-xs text-slate-900">IELTS Band Progression Trajectory</h4>
              <p className="text-[10px] text-slate-400">Score evolution across consecutive practice sessions</p>
            </div>
            <div className="h-56 w-full">
              {progressionData.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={progressionData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                    <XAxis dataKey="session" stroke="#94a3b8" fontSize={10} />
                    <YAxis domain={[4.0, 9.0]} stroke="#94a3b8" fontSize={10} />
                    <Tooltip
                      contentStyle={{ backgroundColor: '#fff', borderRadius: '12px', fontSize: '11px', border: '1px solid #e2e8f0' }}
                    />
                    <Line type="monotone" dataKey="overall" stroke="#0D9488" strokeWidth={2.5} name="Overall Band" />
                    <Line type="monotone" dataKey="pronunciation" stroke="#0ea5e9" strokeWidth={1.5} name="Pronunciation" />
                    <Line type="monotone" dataKey="fluency" stroke="#8b5cf6" strokeWidth={1.5} name="Fluency" />
                  </LineChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-center p-4 text-slate-400">
                  <Info className="w-8 h-8 mb-2 text-slate-300 stroke-1" />
                  <p className="font-semibold text-xs text-slate-600">Chưa có bài thi nào được chấm điểm</p>
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    Hãy hoàn thành và chấm điểm phiên nói trong Conversation Practice để ghi nhận tiến độ.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Weekly Practice Bar Chart */}
          <div className="p-4 rounded-3xl border border-slate-200 bg-white shadow-2xs space-y-3 min-w-0">
            <div>
              <h4 className="font-bold text-xs text-slate-900">Weekly Practice Minutes</h4>
              <p className="text-[10px] text-slate-400">Daily time spent speaking this week</p>
            </div>
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={weeklyData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="day" stroke="#94a3b8" fontSize={10} />
                  <YAxis stroke="#94a3b8" fontSize={10} />
                  <Tooltip
                    contentStyle={{ backgroundColor: '#fff', borderRadius: '12px', fontSize: '11px', border: '1px solid #e2e8f0' }}
                  />
                  <Bar dataKey="minutes" fill="#14B8A6" radius={[6, 6, 0, 0]} name="Minutes" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
