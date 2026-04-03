"use client"

import { useState, FormEvent, useEffect } from 'react';
import { useAuth, useUser } from '@clerk/nextjs';
import DatePicker from 'react-datepicker';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import { fetchEventSource } from '@microsoft/fetch-event-source';
import { Protect, PricingTable, UserButton } from '@clerk/nextjs';

function ConsultationForm() {
    const { getToken } = useAuth();
    const { user } = useUser();
    // Form state
    const [patientName, setPatientName] = useState('');
    const [patientEmail, setPatientEmail] = useState('');
    const [visitDate, setVisitDate] = useState<Date | null>(new Date());
    const [notes, setNotes] = useState('');

    // Streaming state
    const [output, setOutput] = useState('');
    const [loading, setLoading] = useState(false);
    const [sendEmailLoading, setSendEmailLoading] = useState(false);
    const [emailStatusModal, setEmailStatusModal] = useState<{
        open: boolean;
        variant: 'success' | 'error';
        message: string;
    }>({ open: false, variant: 'success', message: '' });

    useEffect(() => {
        if (!emailStatusModal.open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setEmailStatusModal((m) => ({ ...m, open: false }));
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [emailStatusModal.open]);

    const handleSendEmail = async (output: string) => {
        const jwt = await getToken();
        if (!jwt) {
            return null;
        }
        if (!patientEmail.trim()) {
            alert('Please enter the patient email before sending.');
            return null;
        }

        return fetch('/api/send-email', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${jwt}`,
            },
            body: JSON.stringify({
                instruction: output,
                patient_email: patientEmail.trim(),
            }),
        });
    }

    async function handleSendEmailClick() {
        setSendEmailLoading(true);
        try {
            const res = await handleSendEmail(output);
            if (!res) return;

            const data = (await res.json().catch(() => ({}))) as {
                result?: { ok?: boolean; error?: string; smtp?: { to?: string } };
            };

            if (res.ok && data.result?.ok) {
                const to = data.result.smtp?.to ?? patientEmail.trim();
                setEmailStatusModal({
                    open: true,
                    variant: 'success',
                    message: `Your message was sent successfully to ${to}.`,
                });
                return;
            }

            const errText =
                (typeof data.result?.error === 'string' && data.result.error) ||
                (!res.ok ? `Request failed (${res.status})` : 'The email could not be sent.');
            setEmailStatusModal({
                open: true,
                variant: 'error',
                message: errText,
            });
        } catch {
            setEmailStatusModal({
                open: true,
                variant: 'error',
                message: 'Network error. Please check your connection and try again.',
            });
        } finally {
            setSendEmailLoading(false);
        }
    }

    function handleEmailModalOk() {
        setEmailStatusModal({ open: false, variant: 'success', message: '' });
        setPatientName('');
        setPatientEmail('');
        setVisitDate(new Date());
        setNotes('');
        setOutput('');
    }

    async function handleSubmit(e: FormEvent) {
        e.preventDefault();
        setOutput('');
        setLoading(true);

        const jwt = await getToken();
        if (!jwt) {
            setOutput('Authentication required');
            setLoading(false);
            return;
        }

        const controller = new AbortController();
        let buffer = '';

        await fetchEventSource('/api/consultation', {
            signal: controller.signal,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${jwt}`,
            },
            body: JSON.stringify({
                patient_name: patientName,
                patient_email: patientEmail,
                date_of_visit: visitDate?.toISOString().slice(0, 10),
                notes,
                logged_in_user: user?.fullName,
            }),
            onmessage(ev) {
                buffer += ev.data;
                setOutput(buffer);
            },
            onclose() { 
                setLoading(false); 
            },
            onerror(err) {
                console.error('SSE error:', err);
                controller.abort();
                setLoading(false);
            },
        });
    }

    return (
        <div className="container mx-auto px-4 py-12 max-w-3xl">
            <h1 className="text-4xl font-bold text-gray-900 dark:text-gray-100 mb-8">
                Consultation Notes
            </h1>

            <form onSubmit={handleSubmit} className="space-y-6 bg-white dark:bg-gray-800 rounded-xl shadow-lg p-8">
                <div className="space-y-2">
                    <label htmlFor="patient" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                        Patient Name
                    </label>
                    <input
                        id="patient"
                        type="text"
                        required
                        value={patientName}
                        onChange={(e) => setPatientName(e.target.value)}
                        className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
                        placeholder="Enter patient's full name"
                    />
                </div>

                <div className="space-y-2">
                    <label htmlFor="patient" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                        Patient Email
                    </label>
                    <input
                        id="patient"
                        type="text"
                        required
                        value={patientEmail}
                        onChange={(e) => setPatientEmail(e.target.value)}
                        className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
                        placeholder="Enter patient's Email Address"
                    />
                </div>

                <div className="space-y-2">
                    <label htmlFor="date" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                        Date of Visit
                    </label>
                    <DatePicker
                        id="date"
                        selected={visitDate}
                        onChange={(d: Date | null) => setVisitDate(d)}
                        dateFormat="yyyy-MM-dd"
                        placeholderText="Select date"
                        required
                        className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
                    />
                </div>

                <div className="space-y-2">
                    <label htmlFor="notes" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                        Consultation Notes
                    </label>
                    <textarea
                        id="notes"
                        required
                        rows={8}
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
                        placeholder="Enter detailed consultation notes..."
                    />
                </div>

                <button 
                    type="submit" 
                    disabled={loading}
                    className="w-full bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white font-semibold py-3 px-6 rounded-lg transition-colors duration-200"
                >
                    {loading ? 'Generating Summary...' : 'Generate Summary'}
                </button>
            </form>

            {output && (
                <section className="mt-8 bg-gray-50 dark:bg-gray-800 rounded-xl shadow-lg p-8">
                    <div className="markdown-content prose prose-blue dark:prose-invert max-w-none">
                        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>
                            {output}
                        </ReactMarkdown>
                    </div>

                    <button
                        onClick={() => void handleSendEmailClick()}
                        type="button"
                        disabled={sendEmailLoading}
                        className="mt-4 w-full bg-gray-500 hover:bg-gray-700 disabled:bg-gray-400 text-white font-semibold py-3 px-6 rounded-lg transition-colors duration-200"
                    >
                        {sendEmailLoading ? 'Sending…' : 'Send Email'}
                    </button>
                </section>
            )}

            {emailStatusModal.open && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="email-status-title"
                    onClick={() => setEmailStatusModal((m) => ({ ...m, open: false }))}
                >
                    <div
                        className="w-full max-w-md rounded-xl bg-white dark:bg-gray-800 shadow-xl border border-gray-200 dark:border-gray-600 p-6"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <h2
                            id="email-status-title"
                            className={`text-lg font-semibold mb-2 ${
                                emailStatusModal.variant === 'success'
                                    ? 'text-green-700 dark:text-green-400'
                                    : 'text-red-700 dark:text-red-400'
                            }`}
                        >
                            {emailStatusModal.variant === 'success' ? 'Email sent' : 'Could not send email'}
                        </h2>
                        <p className="text-gray-600 dark:text-gray-300 text-sm leading-relaxed mb-6">
                            {emailStatusModal.message}
                        </p>
                        <button
                            type="button"
                            onClick={handleEmailModalOk}
                            className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 px-4 rounded-lg transition-colors"
                        >
                            OK
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}


export default function Product() {
    return (
        <main className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-900 dark:to-gray-800">
            {/* User Menu in Top Right */}
            <div className="absolute top-4 right-4">
                <UserButton showName={true} />
            </div>

            {/* Subscription Protection */}
            <Protect
                plan="premium_subscription"
                fallback={
                    <div className="container mx-auto px-4 py-12">
                        <header className="text-center mb-12">
                            <h1 className="text-5xl font-bold bg-gradient-to-r from-blue-600 to-indigo-600 bg-clip-text text-transparent mb-4">
                                Healthcare Professional Plan
                            </h1>
                            <p className="text-gray-600 dark:text-gray-400 text-lg mb-8">
                                Streamline your patient consultations with AI-powered summaries
                            </p>
                        </header>
                        <div className="max-w-4xl mx-auto">
                            <PricingTable />
                        </div>
                    </div>
                }
            >
                <ConsultationForm />
            </Protect>
        </main>
    );
}