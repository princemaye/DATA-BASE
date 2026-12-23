// Resolve group participants to real phone numbers.
//
// In LID-addressed groups participant.id is "<lid>@lid" and the phone
// fields (pn / jid / phoneNumber) are often missing from cached
// metadata, so commands that only read those fields find zero numbers.
// Resolution chain, cheapest first:
//   1. phone fields already on the participant object
//   2. fresh groupMetadata() refetch (often returns pn fields the
//      cached copy lacked), merged by lid/id
//   3. Baileys LID->PN mapping (signalRepository.lidMapping)
//   4. contact store lookup by lid
// Unresolved participants are counted as skipped, never turned into
// fake phone numbers from their LID digits.

function digitsFrom(value) {
    if (value == null) return null;
    const s = String(value).trim();
    if (!s) return null;
    // Never accept LID / group / broadcast ids as phone numbers.
    if (/@(lid|g\.us|broadcast|newsletter)$/i.test(s)) return null;
    const user = s.split("@")[0].split(":")[0];
    const digits = user.replace(/[^0-9]/g, "");
    if (!/^[0-9]{7,15}$/.test(digits)) return null;
    // A bare value must look like a phone, not random text with digits.
    if (!s.includes("@") && !/^\+?[0-9][0-9\s-]*$/.test(s)) return null;
    return digits;
}

const PHONE_FIELDS = [
    "phoneNumber",
    "pn",
    "participantPn",
    "senderPn",
    "jid",
    "participantAlt",
    "alt",
    "id",
];

function phoneFromParticipant(p) {
    if (!p || typeof p !== "object") return null;
    for (const field of PHONE_FIELDS) {
        const phone = digitsFrom(p[field]);
        if (phone) return phone;
    }
    return null;
}

function lidFromParticipant(p) {
    if (!p || typeof p !== "object") return null;
    for (const field of ["lid", "id", "jid", "participant", "participantLid"]) {
        const v = p[field];
        if (typeof v === "string" && v.endsWith("@lid")) {
            return v.split(":")[0].replace(/:.*@/, "@");
        }
    }
    return null;
}

function nameFromParticipant(p, phone) {
    const name =
        p?.notify || p?.name || p?.pushName || p?.verifiedName || null;
    return name ? String(name).trim() : `+${phone}`;
}

function lidMappingOf(conn) {
    return (
        conn?.signalRepository?.lidMapping ||
        conn?.lidMapping ||
        conn?.authState?.lidMapping ||
        null
    );
}

async function pnForLid(conn, lid) {
    const mapping = lidMappingOf(conn);
    if (mapping) {
        for (const fn of ["getPNForLID", "getPhoneNumberForLID", "pnForLid"]) {
            if (typeof mapping[fn] === "function") {
                try {
                    const phone = digitsFrom(await mapping[fn].call(mapping, lid));
                    if (phone) return phone;
                } catch {}
            }
        }
    }
    // Contact store: object keyed by jid/lid, or array of contacts.
    try {
        const stores = [conn?.store?.contacts, conn?.contacts];
        for (const store of stores) {
            if (!store) continue;
            const hit = Array.isArray(store)
                ? store.find((c) => c?.id === lid || c?.lid === lid)
                : store[lid];
            const phone = phoneFromParticipant(hit);
            if (phone) return phone;
        }
        if (typeof conn?.getContact === "function") {
            const phone = phoneFromParticipant(await conn.getContact(lid));
            if (phone) return phone;
        }
    } catch {}
    return null;
}

// Returns { contacts: [{phone, name}], skipped, total } deduped by phone.
async function resolveParticipantPhones(conn, participants, opts = {}) {
    const list = Array.isArray(participants) ? participants : [];
    const byPhone = new Map();
    let pending = [];

    const add = (p, phone) => {
        if (phone && !byPhone.has(phone)) {
            byPhone.set(phone, { phone, name: nameFromParticipant(p, phone) });
        }
    };

    for (const p of list) {
        const phone = phoneFromParticipant(p);
        if (phone) add(p, phone);
        else pending.push(p);
    }

    // Fresh metadata refetch: cached copies in LID groups often lack pn.
    if (pending.length && opts.groupJid && typeof conn?.groupMetadata === "function") {
        try {
            const fresh = await conn.groupMetadata(opts.groupJid);
            const freshList = fresh?.participants || [];
            const byKey = new Map();
            for (const fp of freshList) {
                for (const key of [fp?.lid, fp?.id, fp?.jid]) {
                    if (key) byKey.set(String(key).replace(/:.*@/, "@"), fp);
                }
            }
            const still = [];
            for (const p of pending) {
                const lid = lidFromParticipant(p);
                const match =
                    (lid && byKey.get(lid)) ||
                    (p?.id && byKey.get(String(p.id).replace(/:.*@/, "@")));
                const phone = phoneFromParticipant(match);
                if (phone) add({ ...match, ...p, notify: p?.notify || match?.notify }, phone);
                else still.push(p);
            }
            pending = still;
        } catch {}
    }

    // LID -> PN mapping / contact store, in parallel.
    if (pending.length) {
        const results = await Promise.allSettled(
            pending.map(async (p) => {
                const lid = lidFromParticipant(p);
                return lid ? pnForLid(conn, lid) : null;
            }),
        );
        const still = [];
        results.forEach((r, i) => {
            const phone = r.status === "fulfilled" ? r.value : null;
            if (phone) add(pending[i], phone);
            else still.push(pending[i]);
        });
        pending = still;
    }

    return {
        contacts: [...byPhone.values()],
        skipped: pending.length,
        total: list.length,
    };
}

// Order-preserving variant for display commands (online, tagall,
// participants): one entry per participant, phone null when hidden.
// jid is the mention/display JID: real phone JID when resolved,
// otherwise the participant's own id (mentioning @lid still pings).
async function resolveParticipantList(conn, participants, opts = {}) {
    const list = Array.isArray(participants) ? participants : [];
    const out = list.map((p) => ({
        participant: p,
        phone: phoneFromParticipant(p),
        jid: null,
    }));
    let pending = out.filter((e) => !e.phone);

    if (pending.length && opts.groupJid && typeof conn?.groupMetadata === "function") {
        try {
            const fresh = await conn.groupMetadata(opts.groupJid);
            const byKey = new Map();
            for (const fp of fresh?.participants || []) {
                for (const key of [fp?.lid, fp?.id, fp?.jid]) {
                    if (key) byKey.set(String(key).replace(/:.*@/, "@"), fp);
                }
            }
            for (const e of pending) {
                const lid = lidFromParticipant(e.participant);
                const match =
                    (lid && byKey.get(lid)) ||
                    (e.participant?.id &&
                        byKey.get(String(e.participant.id).replace(/:.*@/, "@")));
                e.phone = phoneFromParticipant(match);
            }
            pending = pending.filter((e) => !e.phone);
        } catch {}
    }

    if (pending.length) {
        await Promise.allSettled(
            pending.map(async (e) => {
                const lid = lidFromParticipant(e.participant);
                if (lid) e.phone = await pnForLid(conn, lid);
            }),
        );
    }

    for (const e of out) {
        e.jid = e.phone
            ? `${e.phone}@s.whatsapp.net`
            : e.participant?.id || e.participant?.jid || null;
    }
    return out;
}

// Resolve one JID (often @lid from a quote/mention) to phone digits.
// opts: { groupJid, participants } for the metadata/participant routes.
async function resolveJidPhone(conn, jid, opts = {}) {
    if (!jid || typeof jid !== "string") return null;
    const direct = digitsFrom(jid);
    if (direct) return direct;
    if (!jid.endsWith("@lid")) return null;

    try {
        if (typeof conn?.getJidFromLid === "function") {
            const phone = digitsFrom(await conn.getJidFromLid(jid));
            if (phone) return phone;
        }
    } catch {}

    const fromMapping = await pnForLid(conn, jid);
    if (fromMapping) return fromMapping;

    let list = opts.participants;
    if (!list && opts.groupJid && typeof conn?.groupMetadata === "function") {
        try {
            list = (await conn.groupMetadata(opts.groupJid))?.participants;
        } catch {}
    }
    const match = (list || []).find(
        (p) => p?.id === jid || p?.lid === jid || p?.jid === jid,
    );
    return phoneFromParticipant(match);
}

module.exports = {
    digitsFrom,
    phoneFromParticipant,
    lidFromParticipant,
    pnForLid,
    resolveParticipantPhones,
    resolveParticipantList,
    resolveJidPhone,
};
