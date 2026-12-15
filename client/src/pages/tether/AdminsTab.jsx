import React, { useState, useEffect, useCallback } from 'react';
import { Plus, Trash2, AlertTriangle } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { tetherApi, authHeader } from './tetherApi';

const EMPTY_FORM = { name: '', email: '', password: '', communityId: '' };

export default function AdminsTab() {
  const [admins, setAdmins] = useState([]);
  const [communities, setCommunities] = useState([]);
  const [assigning, setAssigning] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [creating, setCreating] = useState(false);

  // The server is the source of truth for who owns what: reload after every change
  // instead of patching local state, so the two lists never drift apart.
  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    try {
      const [members, owned] = await Promise.all([
        tetherApi.get('/admin/members', { headers: authHeader() }),
        tetherApi.get('/admin/communities', { headers: authHeader() }),
      ]);
      setAdmins(members.data);
      setCommunities(owned.data);
    } catch (err) {
      if (err.response?.status === 403) toast.error('גישה מותרת לסופר-אדמין בלבד');
      else toast.error(err.response?.data?.message || 'שגיאה בטעינה');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const adminById = Object.fromEntries(admins.map(a => [a.id, a]));

  const createAdmin = async (e) => {
    e.preventDefault();
    setCreating(true);
    try {
      const body = { ...form, communityId: form.communityId || undefined };
      await tetherApi.post('/admin/members/invite', body, { headers: authHeader() });
      toast.success(form.communityId ? 'חשבון המנהל נוצר והקהילה שויכה אליו' : 'חשבון המנהל נוצר');
      setForm(EMPTY_FORM);
      setShowCreate(false);
      await load({ quiet: true });
    } catch (err) {
      toast.error(err.response?.data?.message || 'יצירת המנהל נכשלה');
    } finally {
      setCreating(false);
    }
  };

  const assignManager = async (communityId, adminId) => {
    if (!adminId || assigning) return;
    const manager = adminById[adminId];
    const community = communities.find(c => c.id === communityId);
    if (!manager || !community) return;
    if (!confirm(`להעביר את ניהול הקהילה "${community.name}" וכל מכשיריה אל ${manager.name}?`)) return;
    setAssigning(communityId);
    try {
      await tetherApi.put(`/admin/communities/${communityId}/manager`, { adminId }, { headers: authHeader() });
      toast.success('מנהל הקהילה עודכן');
      await load({ quiet: true });
    } catch (err) { toast.error(err.response?.data?.message || 'שיוך המנהל נכשל'); }
    finally { setAssigning(null); }
  };

  const removeAdmin = async (admin) => {
    if (admin.communities?.length) {
      toast.error(`קודם יש להעביר את הקהילות של ${admin.name} למנהל אחר`);
      return;
    }
    if (!confirm(`למחוק לצמיתות את המנהל ${admin.name} (${admin.email})?\nהוא יתנתק מיד, והאימייל יתפנה לשימוש מחדש.`)) return;
    setRemoving(admin.id);
    try {
      await tetherApi.delete(`/admin/members/${admin.id}`, { headers: authHeader() });
      toast.success('המנהל נמחק');
      await load({ quiet: true });
    } catch (err) {
      toast.error(err.response?.data?.message || 'מחיקת המנהל נכשלה');
    } finally {
      setRemoving(null);
    }
  };

  if (loading) return <div className="text-center py-16 text-gray-400">טוען...</div>;

  const activeAdmins = admins.filter(a => a.active !== false);

  return (
    <div className="space-y-4" dir="rtl">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-gray-800">מנהלי קהילות ({admins.length})</h2>
        <button onClick={() => setShowCreate(!showCreate)}
          className="flex items-center gap-1.5 bg-blue-900 text-white text-sm px-3 py-1.5 rounded-lg hover:bg-blue-800 transition">
          <Plus size={15} /> הוסף מנהל
        </button>
      </div>

      {showCreate && (
        <form onSubmit={createAdmin} className="bg-gray-50 border border-gray-200 rounded-xl p-4 space-y-3">
          <h3 className="font-medium text-gray-700">חשבון אישי למנהל קהילה</h3>
          <p className="text-sm text-gray-500">האימייל הוא שם המשתמש. אפשר לשייך קהילה עכשיו או מאוחר יותר.</p>
          {[
            { key: 'name',     placeholder: 'שם מלא',  type: 'text' },
            { key: 'email',    placeholder: 'אימייל',  type: 'email' },
            { key: 'password', placeholder: 'סיסמה (לפחות 8 תווים)', type: 'password' },
          ].map(f => (
            <input key={f.key} type={f.type} aria-label={f.placeholder} placeholder={f.placeholder} value={form[f.key]} required
              minLength={f.key === 'password' ? 8 : undefined} disabled={creating}
              autoComplete={f.key === 'password' ? 'new-password' : 'off'}
              onChange={e => setForm(prev => ({ ...prev, [f.key]: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          ))}
          <label className="block text-sm text-gray-700">
            קהילה לניהול (לא חובה)
            <select disabled={creating} value={form.communityId}
              onChange={e => setForm(prev => ({ ...prev, communityId: e.target.value }))}
              className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 bg-white">
              <option value="">ללא שיוך כרגע</option>
              {communities.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name}{adminById[c.adminId] ? ` (כרגע: ${adminById[c.adminId].name})` : ''}
                </option>
              ))}
            </select>
          </label>
          {form.communityId && (
            <p className="text-xs text-amber-700">השיוך מחליף את המנהל הנוכחי של הקהילה. המכשירים, קוד הקהילה וההגדרות נשמרים.</p>
          )}
          <div className="flex gap-2">
            <button type="submit" disabled={creating} className="bg-blue-900 text-white px-4 py-1.5 rounded-lg text-sm hover:bg-blue-800 disabled:opacity-60">
              {creating ? 'יוצר...' : 'צור חשבון'}
            </button>
            <button type="button" disabled={creating} onClick={() => { setShowCreate(false); setForm(EMPTY_FORM); }} className="text-gray-500 text-sm hover:text-gray-700">ביטול</button>
          </div>
        </form>
      )}

      <section className="space-y-2">
        <h3 className="font-semibold text-gray-800">שיוך קהילות למנהלים</h3>
        {communities.length === 0 && <p className="text-sm text-gray-500">אין קהילות. יש ליצור קהילה בלשונית הקהילות.</p>}
        {communities.map(c => {
          const owner = adminById[c.adminId];
          const orphan = !owner || owner.active === false;
          return (
            <div key={c.id} className={`bg-white border rounded-xl p-4 ${orphan ? 'border-amber-300' : 'border-gray-200'}`}>
              <div className="font-medium">{c.name} · {c.deviceCount} מכשירים</div>
              {orphan && (
                <div className="flex items-center gap-1 text-xs text-amber-700 mt-1">
                  <AlertTriangle size={13} /> לקהילה אין מנהל פעיל — בחר מנהל
                </div>
              )}
              <label className="block text-sm text-gray-600 mt-2">
                מנהל הקהילה
                <select value={owner && owner.active !== false ? c.adminId : ''} disabled={!!assigning || creating}
                  onChange={e => assignManager(c.id, e.target.value)}
                  className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 bg-white">
                  <option value="" disabled>בחר מנהל</option>
                  {activeAdmins.map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {a.email}{a.role === 'superadmin' ? ' (סופר אדמין)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          );
        })}
      </section>

      <section className="space-y-2">
        <h3 className="font-semibold text-gray-800">חשבונות מנהלים</h3>
        {admins.map(a => {
          const owns = a.communities || [];
          return (
            <div key={a.id} className="bg-white border border-gray-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-medium text-gray-800">{a.name}</div>
                <div className="text-xs text-gray-500">{a.email}</div>
                <div className="flex flex-wrap items-center gap-1 mt-1">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${a.role === 'superadmin' ? 'bg-purple-100 text-purple-700' : 'bg-blue-100 text-blue-700'}`}>
                    {a.role === 'superadmin' ? 'סופר אדמין' : 'מנהל'}
                  </span>
                  {a.active === false && <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 text-red-700">הגישה בוטלה</span>}
                </div>
                <div className="text-xs text-gray-600 mt-1">
                  {owns.length ? `קהילות: ${owns.map(c => c.name).join(', ')}` : 'לא משויך לאף קהילה'}
                </div>
              </div>
              <button aria-label={`מחק את ${a.name}`} title={owns.length ? 'יש להעביר את הקהילות למנהל אחר לפני המחיקה' : 'מחק מנהל'}
                disabled={removing === a.id} onClick={() => removeAdmin(a)}
                className={`p-1.5 rounded shrink-0 ${owns.length ? 'text-gray-300 cursor-not-allowed' : 'text-red-400 hover:text-red-600'}`}>
                <Trash2 size={15} />
              </button>
            </div>
          );
        })}
      </section>
    </div>
  );
}
