# ByLane Design PRD (from John, 2027-01-01)

## Tokens
- bg.canvas #F5F7F9; surface.card #FFFFFF; surface.muted #F0F2F5
- brand.navy #162E63; accent.teal #1AB394; accent.mint #E3F5F1, dashed ring #B8DED6
- status.online #22C55E; text.primary #111827; text.secondary #6B7280; text.muted #9CA3AF; border.subtle #E5E7EB

## Typography (Inter/SF Pro)
- Wordmark 22/700 tracking -0.4; subtitle 13/500 secondary; card title 16/600
- Section label 11/700 uppercase tracking +0.8; body/file 14/600; metadata 12/400 secondary
- Mono network 12/500 tabular; button 14/600; tab label 11/500

## Icons (1.75-2px stroke, rounded caps)
- Send Files paper plane 18 white; Receive inbox tray down arrow 18 #111827
- File types 22 #64748B outlined doc / zip
- Peer chips: 28 avatar + 14 phone; device-only centred 22 phone outline
- Bottom nav 22: Home filled house navy active; Files outlined folder grey; Scan QR brackets 24 white in 52 navy circle; Messages outlined bubble; Settings outlined gear

## Spacing/radii/shadows
- Screen padding 16; QR card r20; Live Activity r20; dock r32 pill; buttons/pills 999; PIN badge 999
- QR card shadow 0 12 32 rgba(22,46,99,.08); peer chips 0 4 12 rgba(0,0,0,.06); activity/dock 0 6 24 rgba(0,0,0,.06); Scan FAB 0 8 20 rgba(22,46,99,.30)

## Components
1. Header: ByLane + SF · Local left, clean right (profile pic per earlier instruction)
2. Radar: 3 concentric dashed rings 160/240/320 dia centred behind QR card; radial mint fill teal 12%->0; 4 peer chips 48 dia white, 10 online dot top-right, along outer rings
3. QR card 210 wide white: title, 130x130 QR 4-module quiet zone, live dot + IP/port + PIN pill, Scan to connect
4. Action row: 2 equal 46 tall pills, 12 gap; Send Files solid navy, Receive white 1px border
5. Live Activity: header, incoming row Accept navy pill/Decline muted pill, 1px #F0F2F5 divider, transfer row right 62%, 4 tall progress track #E5E7EB gradient navy->teal
6. Floating dock 64 tall white pill 16 above home indicator, Scan 52 raised -14 centre

## Functional notes (adapt to existing secure protocol; do not downgrade auth)
- mDNS _bylane._tcp discovery; local server; QR+PIN auth (existing: PIN proof inside E2EE, SAS); chunked streaming progress ~150ms; approval flow pending in Live Activity.

## Extra John instructions
- Light only, no dark. Blue toggles. Profile pic working. Messages: no groups at start, New Group to create later, whole UI fixed. Files sections fixed. Simple, spacing exact.
