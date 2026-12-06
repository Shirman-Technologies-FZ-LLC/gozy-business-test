import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.worksheet.datavalidation import DataValidation

S = []  # (step_no, name, ref, tasks[(num, system, task, owner, needs, done_when, status)])
def step(n, name, ref, tasks): S.append((n, name, ref, tasks))

step('0', 'Setup + database', 'done', [
 ('0.1','WhatsApp number now used for Gozy Business','—','AK','—','Number reaches the TEST server','Done'),
 ('0.2','Webhook to business-api-test; secrets in Secrets Manager; server restarted','—','AK','0.1','Test "hi" answered','Done'),
 ('0.3','2 database webhooks (driver assigned, trip completed)','—','AK','—','Both triggers exist','Done'),
 ('0.4','AviationStack key in Secrets Manager (test)','—','AK','—','Flight lookup works','Not started'),
 ('0.5','Claude pushes code to gozy-business-test (GitHub integration)','—','AK','—','Push works','Done'),
 ('0.6','Test logins: ops user for the test Command Center; 2 test drivers','—','AK + Claude','—','Logins work','Not started'),
 ('0.7','Companies, packages, offices + shared places','—','Claude','0.5','Tables in test DB','Done'),
 ('0.8','Users, access, guest tokens, own places + Gozy IDs','—','Claude','0.7','Tables in test DB','Done'),
 ('0.9','Hubs, sites, office codes, cars, driver on car','—','Claude','0.7','Tables in test DB','Done'),
 ('0.10','Token ledger, tasks, invoices','—','Claude','0.7','Tables in test DB','Done'),
 ('0.11','Business fields on trips + routines; one name: users / user_id','—','Claude','0.8','Fields in test DB','Done'),
 ('0.12','Company security (portal login sees only its company)','—','Claude','0.7–0.11','Sara sees only her company','Done'),
 ('0.13','Test company ACME (DC950): 5 users, 2 offices, 3 places, 3 cars, 2 drivers','—','Claude','0.12','ACME in test DB','Done'),
 ('0.14','Study B2C: read all code (backend, AI, Command Center, driver app, DB) + CTO Technical Transfer → B2C system map (trip flow; per module reuse / adapt / switch off)','—','Claude (Architect)','—','docs/B2C_System_Map.md in repo + project','Not started'),
 ('0.15','Safety gates in CI: code check, rule tests, DB test, journey tests, AI test set — deploy blocked if any fails; server applies DB changes itself','—','Claude (Lead)','0.14','Gates run on every push','Not started'),
])

step('1','WhatsApp AI + backend','the brain — every other product uses it',[
 ('1.1','Recognise the person: WhatsApp number → user, company, role, access','B3.6.3','Claude','0.13','Layla recognised','Done'),
 ('1.2','Access check: one function for all channels (allowed / not allowed / reason)','B3.7.8','Claude','1.1','Right answer for each ACME user','Done'),
 ('1.3','Invitation + activation: from the list; company QR + code to work email','B3.2.4–B3.2.5, B3.6.1','Claude','1.1','Ravi activates','Done'),
 ('1.4','WhatsApp replies: welcome tips; unknown number, blocked, not activated','B3.6, B3.2.8','Claude','1.3','Each case gets its reply','Done'),
 ('1.5','Portal data: people + access (add, list upload, block, QR invite)','B3.2','Claude','1.3','Calls work with ACME','Done'),
 ('1.6','Remove B2C parts: waitlist, personal packages, top-ups, low-balance texts, Commute Flex rule','—','Claude','1.4','No B2C logic or text left',''),
 ('1.7','No minimum notice: any pickup time, incl. now','B3.7.1','Claude','1.6','"now" accepted',''),
 ('1.8','"ride" → "trip" in all texts; no tokens on booking cards','B3 words','Claude','1.6','No "ride" anywhere',''),
 ('1.9','Brain: one open request per person; messages seconds apart read together','B3.7','Claude','1.6','No double cards',''),
 ('1.10','Brain: AI turns a message into one request; code asks one fixed question per missing part','B3.7','Claude','1.9','No AI free text during booking',''),
 ('1.11','Places by name: offices, shared places, own places, base office','B3.6.4','Claude','1.10','"office" → ACME HQ',''),
 ('1.12','One trip, later or now: schedule card, yellow → green, tracking link; change, cancel, status','B3.7.1, B3.9','Claude','1.11','Bookings A#### + cards',''),
 ('1.13','Token rules B4.1 → company ledger (same emirate 1, under 7.1 km 0.5, airport 2, inter-emirate)','B4.1','Claude','1.12','Ledger rows right',''),
 ('1.14','Waiting + cancel rules B4.2 (20/10 min free, +0.5 per 30 min, no-show 1, office free)','B4.2','Claude','1.13','Test cases pass',''),
 ('1.15','Trip complete: km + tokens card, rating, problem report','B3.11','Claude','1.13','Complete card right',''),
 ('1.16','Dispatch: car type, dedicated car kept free, order on-site → chain → hub → cloud fleet','B2 access, B6','Claude','1.12','Right car ranked',''),
 ('1.17','Assignment = acknowledge; 2 min AI call; 5 min next car; fallback to today\'s logic','B6','Claude','1.16','Timers work',''),
 ('1.18','Portal data: dashboard + trips list','B3.4.1, B3.4.3','Claude','1.15','Calls work with ACME',''),
 ('1.19','"Come" + stay with me','B3.7.1, B3.7.10','Claude','1.15','"come" → car → destination later',''),
 ('1.20','Stops (+0.5 per stop)','B3.7.4','Claude','1.15','Tokens right',''),
 ('1.21','In-car QR → destination + stops (only during a company trip)','B3.7.11','Claude','1.19','Scan sets the destination',''),
 ('1.22','Routine + 8 PM day card [OK] [Change time] [Cancel tomorrow]; pause; holidays','B3.7.2','Claude','1.15','Runs a full week',''),
 ('1.23','Airport pickup: ticket, flight follow-up, welcome, 40 min free','B3.7.3','Claude','0.4, 1.15','Delay moves the pickup',''),
 ('1.24','Book for others: booker + traveller get cards; task T-#####','B3.7.6','Claude','1.15','Both get cards + task',''),
 ('1.25','Team trip + 2-car split','B3.7.5','Claude','1.24','Each member own card',''),
 ('1.26','Many cars at once + tracking list','B3.7.9','Claude','1.24','10 cars test',''),
 ('1.27','Portal data: task board','B3.4.2','Claude','1.24','Calls work with ACME',''),
 ('1.28','Guests: trips arranged + guest with own tokens','B3.12–B3.13','Claude','1.24','Limits respected',''),
 ('1.29','Portal data: add guest','B3.2.9','Claude','1.28','Calls work with ACME',''),
 ('1.30','AI test set: real messages with expected results; runs before every deploy','—','Claude','1.28','All pass',''),
 ('1.31','Month end: usage summary (above base ≤20% / >20%, extra km, carry-over), invoice data + Excel','B3.5','Claude','1.13','Invoice = usage report',''),
 ('1.32','Portal data: tokens + usage, billing, settings (offices, places)','B3.4.5, B3.5.3, B3.1.5','Claude','1.31','Calls work with ACME',''),
 ('1.33','Company data for the Command Center: companies, packages, offices, hubs, sites, cars','B3.1.2','Claude','0.13','Calls work',''),
 ('1.34','Remove subscriber_id from trips + routines','—','Claude','1.31','Nothing called subscriber',''),
 ('1.35','Product test on WhatsApp: one trip, come, stops, QR, routine, airport, team, guest (driver simulated)','all B3.7','AK + Claude','1.1–1.34','All pass on the test number',''),
])
step('2','Driver app','the driver does the trip',[
 ('2.1','Business build: Business test DB, own package name + Firebase','—','Claude → AK builds','0.6','Never touches Gozy live',''),
 ('2.2','Pick car at shift start (links the car QR)','B6','Claude','2.1','QR finds the trip',''),
 ('2.3','Acknowledge only (no decline); car / safety problem button','B6','Claude','1.17','Driver can only acknowledge',''),
 ('2.4','Waiting timers 20 / 10 min','B4.2','Claude','1.14','Timers match B4',''),
 ('2.5','"Come": waiting for destination, arrives automatically; stay-with-me state','B3.7.1, B3.7.10','Claude','1.19','Driver never types it',''),
 ('2.6','Stop list + stop timer','B3.7.4','Claude','1.20','Right stops',''),
 ('2.7','In-car QR: new route shown','B3.7.11','Claude','1.21','Driver sees new route',''),
 ('2.8','Airport screen (meet at arrivals) + 40 min timer','B3.7.3','Claude','1.23','Right data',''),
 ('2.9','Team trip screen (pickup order, seats)','B3.7.5','Claude','1.25','Right data',''),
 ('2.10','Product test: full trips with a real driver phone — one trip, come, stops, QR, airport, team','all B3.7','AK + Claude','2.1–2.9','All pass end to end',''),
])
step('3','Command Center','the Gozy team runs companies, fleet and the day',[
 ('3.1','Companies page: company, package, offices (codes, site mapping)','B3.1.2','Claude','1.33','Team edits ACME',''),
 ('3.2','Fleet pages: hubs, sites, cars, drivers','B3.1.2','Claude','1.33','Team adds a car + maps a site',''),
 ('3.3','Users view per company (role, status, access)','B3.2','Claude','1.5','Team sees ACME users',''),
 ('3.4','Business tags + filters on trips','B3.7','Claude','1.12','ACME trips tagged',''),
 ('3.5','Day plan view','B3.7.2, B6','Claude','1.22','Plan shows ACME trips',''),
 ('3.6','Team trips view','B3.7.5','Claude','1.25','Shows test data',''),
 ('3.7','Month close: review + send invoice','B3.5.2','Claude','1.31','Invoice sent',''),
 ('3.8','Product test: team sets up a new company without SQL, follows a test day, closes the month','B3.1, B3.5','AK + Claude','3.1–3.7','All pass',''),
])
step('4','Customer portal (pages by AK)','the Admin sees and manages the company · AK can start any time',[
 ('4.1','Login + people + access pages (add one, upload list, person page, QR invite)','B3.2','AK','1.5','Layla adds + invites',''),
 ('4.2','Dashboard (cars now, trips today, tokens, tasks) + trips list','B3.4.1, B3.4.3','AK','1.18','Layla sees ACME trips',''),
 ('4.3','Task board','B3.4.2','AK','1.27','Layla sees T-#####',''),
 ('4.4','Add guest (tokens, dates)','B3.2.9','AK','1.29','Layla adds a guest',''),
 ('4.5','Tokens + usage, billing','B3.4.5, B3.5.3','AK','1.32','Shows ACME data',''),
 ('4.6','Settings (offices, places) + Home (simple, no agent)','B3.1.4–B3.1.5','AK','1.32','Shows ACME data',''),
 ('4.7','Product test: Layla runs ACME from the portal for a test day','B3.2–B3.5','AK + Claude','4.1–4.6','All pass',''),
])
step('5','Pilot + go live','all products together',[
 ('5.1','Full week on TEST with ACME: WhatsApp, drivers, Command Center, portal','all','AK + Claude','1–4','Checklist passes',''),
 ('5.2','Fix list from 5.1','—','Claude','5.1','No open blockers',''),
 ('5.3','LIVE setup: number, webhooks, driver app LIVE build','—','AK','5.2','LIVE ready',''),
 ('5.4','golive','—','AK','5.3','First company live',''),
])
A='Arial'
dark='0F4A50'; light='E2EEEC'; stfill='FFF8E1'
thin=Side(style='thin', color='D9D9D9'); B=Border(top=thin,bottom=thin,left=thin,right=thin)
SYSCOL={'Backend':'E8F0FE','WhatsApp':'E6F4EA','Driver app':'FEF3E0','Command Center':'F3E8FD','Customer portal':'FDE7EF','Journey test':'FFF4C2','Setup':'F2F2F2','Database':'F2F2F2','Pilot':'F2F2F2','Go live':'F2F2F2'}

wb=openpyxl.Workbook(); ws=wb.active; ws.title='Phase 1 plan'
ws['A1']='Gozy Business · Phase 1 build plan (product by product)'; ws['A1'].font=Font(name=A,bold=True,size=16,color='0E1F22')
ws['A2']=('Team per task: Product (requirements from B3/B4) → Architect (design on the B2C code) → Developer (build) → Tester (journey tests, without seeing the code) → Challenger (tries to break it) → 5 safety gates → TEST. '
          'One product at a time: 1 WhatsApp AI + backend → 2 Driver app → 3 Command Center. 4 Customer portal = AK, in parallel, any time. '
          'Inside each product, tasks follow the user journey (B3). Each product ends with a product test; step 5 tests all products together. '
          'Until the Command Center exists, companies and cars are set up by SQL. Not in phase 1: email agent, calendar add-in, approval, portal Home agent, Lark.')
ws['A2'].font=Font(name=A,size=10,color='5C6F72'); ws['A2'].alignment=Alignment(wrap_text=True,vertical='top'); ws.merge_cells('A2:H2'); ws.row_dimensions[2].height=58
ws['A3']='Edit only the Status and Note columns. Status: Not started · In progress · Done · Blocked.'; ws['A3'].font=Font(name=A,size=10,color='8A5A1C')
hdr=['#','Task','Journey (B3)','Owner','Needs','Done when','Status','Note']
for i,h in enumerate(hdr,1):
    c=ws.cell(row=5,column=i,value=h); c.font=Font(name=A,bold=True,color='FFFFFF'); c.fill=PatternFill('solid',fgColor=dark); c.border=B
    c.alignment=Alignment(vertical='center')
r=6
for n,name,ref,tasks in S:
    ws.cell(row=r,column=1,value=f'Step {n}'); ws.cell(row=r,column=2,value=f'{name}  ·  {ref}')
    for col in range(1,9):
        c=ws.cell(row=r,column=col); c.font=Font(name=A,bold=True,color=dark); c.fill=PatternFill('solid',fgColor=light); c.border=B
    r+=1
    for num,task,sysn,owner,needs,done,status in tasks:
        vals=[num,task,sysn,owner,needs,done,status or 'Not started','']
        for col,v in enumerate(vals,1):
            c=ws.cell(row=r,column=col,value=v); c.font=Font(name=A,size=10,bold=(task.startswith('Product test') and col==2)); c.border=B
            c.alignment=Alignment(wrap_text=True,vertical='top')
        ws.cell(row=r,column=1).number_format='@'
        ws.cell(row=r,column=7).fill=PatternFill('solid',fgColor=stfill)
        if task.startswith('Product test'):
            for col in (1,2,4,5,6): ws.cell(row=r,column=col).fill=PatternFill('solid',fgColor='FFFBE6')
        r+=1
last=r-1
for k,w in {'A':8,'B':78,'C':20,'D':17,'E':12,'F':32,'G':13,'H':28}.items(): ws.column_dimensions[k].width=w
dv=DataValidation(type='list',formula1='"Not started,In progress,Done,Blocked"',allow_blank=True); ws.add_data_validation(dv); dv.add(f'G6:G{last}')
ws.freeze_panes='A6'

sm=wb.create_sheet('Summary')
sm['A1']='Progress'; sm['A1'].font=Font(name=A,bold=True,size=14)
for i,h in enumerate(['Step','Product','Tasks','Done','% done'],1):
    c=sm.cell(row=3,column=i,value=h); c.font=Font(name=A,bold=True,color='FFFFFF'); c.fill=PatternFill('solid',fgColor=dark)
rng=f"'Phase 1 plan'!$A$6:$A${last}"; st=f"'Phase 1 plan'!$G$6:$G${last}"
row=4
for n,name,ref,tasks in S:
    sm.cell(row=row,column=1,value=n).number_format='@'
    sm.cell(row=row,column=2,value=name)
    sm.cell(row=row,column=3,value=f'=COUNTIFS({rng},"{n}.*")')
    sm.cell(row=row,column=4,value=f'=COUNTIFS({rng},"{n}.*",{st},"Done")')
    sm.cell(row=row,column=5,value=f'=IF(C{row}=0,0,D{row}/C{row})').number_format='0%'
    for col in range(1,6): sm.cell(row=row,column=col).font=Font(name=A)
    row+=1
sm.cell(row=row,column=2,value='Total').font=Font(name=A,bold=True)
sm.cell(row=row,column=3,value=f'=SUM(C4:C{row-1})').font=Font(name=A,bold=True)
sm.cell(row=row,column=4,value=f'=SUM(D4:D{row-1})').font=Font(name=A,bold=True)
c=sm.cell(row=row,column=5,value=f'=IF(C{row}=0,0,D{row}/C{row})'); c.number_format='0%'; c.font=Font(name=A,bold=True)
sm.column_dimensions['B'].width=40
wb.save('Gozy_Business_Phase1_Build_Plan.xlsx')
print('rows',last, 'tasks', sum(len(s[3]) for s in S))
