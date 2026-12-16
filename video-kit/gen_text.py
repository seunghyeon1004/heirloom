import json,sys
kit=sys.argv[1]
plan=json.load(open(f'{kit}/plan.json')); text=json.load(open(f'{kit}/text.json'))
assert len(plan)==len(text)
def ts(t,sep=','):
    ms=round(t*1000); h=ms//3600000; m=ms//60000%60; s=ms//1000%60
    return f'{h:02}:{m:02}:{s:02}{sep}{ms%1000:03}'
def mmss(t): return f'{int(t//60)}:{t%60:04.1f}'
srt=[];vo=['# English voiceover, one line per shot. Start each line at its time (m:ss.s); each fits its slot at about 2.5 words a second.']
rows=[];t=0
for i,((name,take,a,b,sec),(screen,cap,v)) in enumerate(zip(plan,text),1):
    words=len(v.split()); assert words/2.5<=sec+0.01, (name,words,sec)
    for s in (cap,v,screen): assert chr(0xB7) not in s
    srt.append(f'{i}\n{ts(t)} --> {ts(t+sec-0.05)}\n{cap}\n')
    vo.append(f'{mmss(t)}  {name}.mp4  {v}')
    rows.append(f'| {i} | {mmss(t)} to {mmss(t+sec)} | `{name}.mp4` | {screen} | {cap} | {v} |')
    t+=sec
open(f'{kit}/captions.srt','w').write('\n'.join(srt))
open(f'{kit}/voiceover.txt','w').write('\n'.join(vo)+'\n')
open(f'{kit}/raw/rows.md','w').write(chr(10).join(rows)+chr(10))
print('total',t)
