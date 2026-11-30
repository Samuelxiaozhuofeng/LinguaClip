// 多语种词形还原与内容词分词（零 @tauri-apps 依赖，三端含 PWA 共用，gzip 远小于 50 KB）。
// ja 复用 kuromoji + readLooked.jaKey（未下载时静默退化为原词头匹配，绝不抛错或阻塞）；
// en/es/fr/de/no 内置紧凑不规则变形表 + 规则剥离 + 可选 Yomitan formsOf 精确增强。
import type { DictLang } from './dictionary';
import { jaMorphs, jaReady } from './japanese';
import { jaKey } from './readLooked';

export type LemmaResolver = (word: string, lang: DictLang) => string | null;

const WORD_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
const JA_FALLBACK_RE = /[\p{Script=Han}々〆ヶ]+[\p{Script=Hiragana}]*|[\p{Script=Katakana}ー]{2,}|[\p{Script=Hiragana}]{2,}|[A-Za-z][A-Za-z0-9'-]*/gu;
const PURE_NUM = /^\d+(?:[.,:/-]\d+)*$/;
const EDGE_PUNCT = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const FR_ELISION = /^(?:l|d|j|m|n|s|t|c|qu|jusqu|lorsqu|puisqu)'(?=\p{L})/iu;

let externalResolver: LemmaResolver | null = null;
const yomitanCache = new Map<string, string>();
const YOMITAN_CACHE_MAX = 4096;

/** Register an optional custom lemma resolver (e.g. from local Yomitan dictionaries). */
export function registerLemmaResolver(fn: LemmaResolver | null): void {
  externalResolver = fn;
}

/** Feed an inflection -> lemma mapping learned from Yomitan `formsOf` rows. */
export function cacheYomitanLemma(lang: DictLang, form: string, lemma: string): void {
  const f = form.trim().toLowerCase().replace(/’/g, "'");
  const l = lemma.trim().toLowerCase().replace(/’/g, "'");
  if (!f || !l || f === l) return;
  const key = `${lang}\0${f}`;
  if (yomitanCache.size >= YOMITAN_CACHE_MAX && !yomitanCache.has(key)) {
    const first = yomitanCache.keys().next().value;
    if (first !== undefined) yomitanCache.delete(first);
  }
  yomitanCache.set(key, l);
}

/** Clear cached Yomitan lemma hints (mainly for tests). */
export function clearYomitanLemmaCache(): void {
  yomitanCache.clear();
}

// Compact "lemma:form1,form2;..." decoder keeps gzip size tiny while covering high-frequency irregulars.
function parseTable(spec: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const group of spec.split(';')) {
    if (!group) continue;
    const idx = group.indexOf(':');
    if (idx <= 0) continue;
    const lemma = group.slice(0, idx);
    for (const f of group.slice(idx + 1).split(',')) {
      if (f) out[f] = lemma;
    }
  }
  return out;
}

const EN_IRR = parseTable(
  "be:am,is,are,was,were,been,being,isn't,aren't,wasn't,weren't;have:has,had,having,haven't,hasn't,hadn't;" +
  "do:does,did,done,doing,don't,doesn't,didn't;go:goes,went,gone,going;say:says,said,saying;" +
  "make:makes,made,making;get:gets,got,gotten,getting;know:knows,knew,known;think:thinks,thought;" +
  "take:takes,took,taken,taking;see:sees,saw,seen;come:comes,came,coming;give:gives,gave,given,giving;" +
  "find:finds,found;tell:tells,told;become:becomes,became,becoming;leave:leaves,left,leaving;" +
  "feel:feels,felt;bring:brings,brought;begin:begins,began,begun,beginning;keep:keeps,kept;" +
  "hold:holds,held;write:writes,wrote,written,writing;stand:stands,stood;hear:hears,heard;" +
  "let:lets,letting;mean:means,meant;set:sets,setting;meet:meets,met;run:runs,ran,running;" +
  "pay:pays,paid;sit:sits,sat,sitting;speak:speaks,spoke,spoken;lie:lies,lay,lain,lying;" +
  "lead:leads,led;read:reads;grow:grows,grew,grown;lose:loses,lost,losing;fall:falls,fell,fallen;" +
  "send:sends,sent;build:builds,built;understand:understands,understood;draw:draws,drew,drawn;" +
  "break:breaks,broke,broken;spend:spends,spent;cut:cuts,cutting;rise:rises,rose,risen,rising;" +
  "drive:drives,drove,driven,driving;buy:buys,bought;wear:wears,wore,worn;choose:chooses,chose,chosen,choosing;" +
  "eat:eats,ate,eaten;drink:drinks,drank,drunk;sing:sings,sang,sung;swim:swims,swam,swum,swimming;" +
  "fly:flies,flew,flown;throw:throws,threw,thrown;catch:catches,caught;teach:teaches,taught;" +
  "fight:fights,fought;seek:seeks,sought;forget:forgets,forgot,forgotten,forgetting;forgive:forgives,forgave,forgiven;" +
  "sleep:sleeps,slept;weep:weeps,wept;sweep:sweeps,swept;creep:creeps,crept;deal:deals,dealt;" +
  "lend:lends,lent;bend:bends,bent;shake:shakes,shook,shaken,shaking;steal:steals,stole,stolen;" +
  "freeze:freezes,froze,frozen,freezing;ride:rides,rode,ridden,riding;hide:hides,hid,hidden,hiding;" +
  "bite:bites,bit,bitten,biting;blow:blows,blew,blown;wake:wakes,woke,woken,waking;tear:tears,tore,torn;" +
  "swear:swears,swore,sworn;bear:bears,bore,borne;strike:strikes,struck,striking;stick:sticks,stuck;" +
  "dig:digs,dug,digging;hang:hangs,hung;win:wins,won,winning;spin:spins,spun,spinning;light:lights,lit;" +
  "shoot:shoots,shot;sell:sells,sold;feed:feeds,fed;bleed:bleeds,bled;breed:breeds,bred;speed:speeds,sped;" +
  "die:dies,died,dying;tie:ties,tied,tying;can:could,can't,couldn't;will:would,won't,wouldn't;shall:should,shouldn't;" +
  "child:children;man:men;woman:women;person:people;mouse:mice;tooth:teeth;foot:feet;goose:geese;ox:oxen;" +
  "knife:knives;wife:wives;life:lives;leaf:leaves;wolf:wolves;half:halves;shelf:shelves;thief:thieves;loaf:loaves;" +
  "good:better,best;bad:worse,worst;far:farther,farthest,further,furthest;little:less,least;much:more,most"
);

const ES_IRR = parseTable(
  'ser:soy,eres,es,somos,sois,son,era,eras,éramos,eran,fui,fuiste,fue,fuimos,fueron,sea,seas,seamos,sean,sido,siendo;' +
  'ir:voy,vas,va,vamos,vais,van,iba,ibas,íbamos,iban,ido,yendo,vaya,vayas,vayamos,vayan,iré,irás,irá,iremos,irán;' +
  'estar:estoy,estás,está,estamos,están,estuve,estuviste,estuvo,estuvimos,estuvieron,esté,estén;' +
  'tener:tengo,tienes,tiene,tenemos,tienen,tuve,tuviste,tuvo,tuvimos,tuvieron,tendré,tendrás,tendrá,tenido,tenga,tengan;' +
  'hacer:hago,haces,hace,hacemos,hacen,hice,hiciste,hizo,hicimos,hicieron,hecho,haré,harás,hará,haga,hagan;' +
  'decir:digo,dices,dice,decimos,dicen,dije,dijiste,dijo,dijimos,dijeron,dicho,diré,dirá,diga,digan,diciendo;' +
  'poder:puedo,puedes,puede,podemos,pueden,pude,pudiste,pudo,pudimos,pudieron,podré,podrá,pueda,puedan,pudiendo;' +
  'querer:quiero,quieres,quiere,queremos,quieren,quise,quisiste,quiso,quisimos,quisieron,querré,querido,quiera,quieran;' +
  'saber:sé,sabes,sabe,sabemos,saben,supe,supiste,supo,supimos,supieron,sabré,sabido,sepa,sepan;' +
  'venir:vengo,vienes,viene,venimos,vienen,vine,viniste,vino,vinimos,vinieron,vendré,venido,venga,viniendo;' +
  'poner:pongo,pones,pone,ponemos,ponen,puse,pusiste,puso,pusimos,pusieron,puesto,pondré,ponga;' +
  'ver:veo,ves,ve,vemos,ven,vi,viste,vio,vimos,vieron,visto,veía,veían;' +
  'dar:doy,das,da,damos,dan,di,diste,dio,dimos,dieron,dado,dé,den;' +
  'haber:he,has,ha,hemos,han,había,habían,hubo,habrá,habido,haya,hayan;' +
  'llegar:llegué,llegaste,llegó,llegamos,llegaron;buscar:busqué,buscó;empezar:empecé,empezó;' +
  'comenzar:comencé,comenzó;jugar:jugué,juego,juegas,juega,juegan;pagar:pagué,pagó;sacar:saqué,sacó;tocar:toqué,tocó;' +
  'dormir:duermo,duermes,duerme,duermen,durmió,durmieron,durmiendo;pedir:pido,pides,pide,piden,pidió,pidieron,pidiendo;' +
  'sentir:siento,sientes,siente,sienten,sintió,sintieron,sintiendo;seguir:sigo,sigues,sigue,siguen,siguió,siguiendo;' +
  'pensar:pienso,piensas,piensa,piensan;encontrar:encuentro,encuentras,encuentra,encuentran;volver:vuelvo,vuelve,vuelven,vuelto;' +
  'morir:muero,muere,mueren,murió,muerto;abrir:abierto;escribir:escrito;romper:roto;traer:traigo,traje,trajo,trajeron;' +
  'salir:salgo,saldré,salga;caer:caigo,cayó,cayeron,caído;oír:oigo,oyes,oye,oyen,oyó,oyeron,oído;' +
  'mejor:mejores;peor:peores;mayor:mayores;menor:menores'
);

const FR_IRR = parseTable(
  'être:suis,es,est,sommes,êtes,sont,étais,était,étions,étiez,étaient,fus,fut,fûmes,furent,été,sois,soit,soyons,soient,serai,seras,sera,serons,seront,serais,serait,étant;' +
  'avoir:ai,as,a,avons,avez,ont,avais,avait,avions,aviez,avaient,eus,eut,eûmes,eurent,eu,eue,eus,eues,aie,ait,ayons,aient,aurai,aura,aurons,auront,aurais,aurait,ayant;' +
  'aller:vais,vas,va,allons,allez,vont,allais,allait,allaient,allé,allée,allés,allées,irai,iras,ira,irons,iront,irais,irait,aille,aillent;' +
  'faire:fais,fait,faisons,faites,font,faisais,faisait,faisaient,fis,fit,firent,ferai,fera,ferons,feront,ferais,ferait,fasse,fassent,faisant;' +
  'dire:dis,dit,disons,dites,disent,disais,disait,disaient,disant;' +
  'pouvoir:peux,peut,pouvons,pouvez,peuvent,pouvais,pouvait,pouvaient,pu,pus,put,purent,pourrai,pourra,pourrais,pourrait,puisse,puissent;' +
  'vouloir:veux,veut,voulons,voulez,veulent,voulais,voulait,voulaient,voulu,voudrai,voudrais,voudrait,veuille;' +
  'savoir:sais,sait,savons,savez,savent,savais,savait,savaient,su,sus,sut,saurai,saurait,sache,sachant;' +
  'voir:vois,voit,voyons,voyez,voient,voyais,voyait,vu,vue,vus,vis,vit,virent,verrai,verra,verrait;' +
  'venir:viens,vient,venons,venez,viennent,venais,venait,venu,venue,venus,vins,vint,vinrent,viendrai,viendra,vienne;' +
  'prendre:prends,prend,prenons,prenez,prennent,prenais,prenait,pris,prise,prirent,prenne,prenant;' +
  'devoir:dois,doit,devons,devez,doivent,devais,devait,dû,due,dus,devrai,devrait,doive;' +
  'mettre:mets,met,mettons,mettez,mettent,mis,mise,mirent;croire:crois,croit,croyons,croient,cru,crut;' +
  'boire:bois,boit,buvons,buvez,boivent,bu,but;lire:lis,lit,lisons,lisez,lisent,lu,lut;' +
  'écrire:écris,écrit,écrivons,écrivez,écrivent,écrite,écrits;vivre:vis,vit,vivons,vivent,vécu,vécut;' +
  'partir:pars,part,partons,partent,parti;sortir:sors,sort,sortons,sortent,sorti;dormir:dors,dort,dormons,dorment;' +
  'connaître:connais,connaît,connaissons,connaissent,connu;recevoir:reçois,reçoit,recevons,reçoivent,reçu;' +
  'œil:yeux;cheval:chevaux;travail:travaux;journal:journaux;animal:animaux;hôpital:hôpitaux;' +
  'beau:beaux,belle,belles,bel;nouveau:nouveaux,nouvelle,nouvelles,nouvel;vieux:vieille,vieilles,vieil'
);

const DE_IRR = parseTable(
  'sein:bin,bist,ist,sind,seid,war,warst,waren,wart,gewesen,sei,seien,wäre,wären,wärst;' +
  'haben:habe,hast,hat,habt,hatte,hattest,hatten,hattet,gehabt,hätte,hätten,hättest;' +
  'werden:werde,wirst,wird,werdet,wurde,wurdest,wurden,wurdet,geworden,würde,würden,würdest;' +
  'können:kann,kannst,könnt,konnte,konntest,konnten,gekonnt,könnte,könnten;' +
  'müssen:muss,musst,müsst,musste,musstest,mussten,gemusst,müsste,müssten;' +
  'wollen:will,willst,wollt,wollte,wolltest,wollten,gewollt;' +
  'sollen:soll,sollst,sollt,sollte,solltest,sollten,gesollt;' +
  'dürfen:darf,darfst,dürft,durfte,durftest,durften,gedurft,dürfte,dürften;' +
  'mögen:mag,magst,mögt,mochte,mochtest,mochten,gemocht,möchte,möchtest,möchten;' +
  'gehen:ging,gingst,gingen,gegangen;kommen:kam,kamst,kamen,gekommen;sehen:sieht,siehst,sah,sahst,sahen,gesehen;' +
  'geben:gibt,gibst,gab,gabst,gaben,gegeben;nehmen:nimmt,nimmst,nahm,nahmst,nahmen,genommen;' +
  'sprechen:spricht,sprichst,sprach,sprachst,sprachen,gesprochen;finden:fand,fandst,fanden,gefunden;' +
  'bleiben:blieb,bliebst,blieben,geblieben;liegen:lag,lagst,lagen,gelegen;stehen:stand,standst,standen,gestanden;' +
  'tun:tut,tust,tat,tatst,taten,getan;wissen:weiß,weißt,wusste,wusstest,wussten,gewusst;' +
  'denken:dachte,dachtest,dachten,gedacht;bringen:brachte,brachtest,brachten,gebracht;' +
  'lesen:liest,las,lasen,gelesen;schreiben:schrieb,schrieben,geschrieben;essen:isst,aß,aßen,gegessen;' +
  'trinken:trank,tranken,getrunken;fahren:fährt,fährst,fuhr,fuhren,gefahren;laufen:läuft,läufst,lief,liefen,gelaufen;' +
  'halten:hält,hältst,hielt,hielten,gehalten;lassen:lässt,ließ,ließen,gelassen;schlafen:schläft,schlief,schliefen,geschlafen;' +
  'tragen:trägt,trug,trugen,getragen;schlagen:schlägt,schlug,geschlagen;ziehen:zog,zogen,gezogen;' +
  'fliegen:flog,flogen,geflogen;helfen:hilft,hilfst,half,halfen,geholfen;sterben:stirbt,starb,starben,gestorben;' +
  'werfen:wirft,warf,warfen,geworfen;treffen:trifft,traf,trafen,getroffen;beginnen:begann,begannen,begonnen;' +
  'gewinnen:gewann,gewannen,gewonnen;verlieren:verlor,verloren;vergessen:vergisst,vergaß,vergaßen;' +
  'gut:besser,beste,besten,bester,bestes;viel:mehr,meiste,meisten;groß:größer,größte,größten;' +
  'haus:häuser,häusern;kind:kinder,kindern;mann:männer,männern;buch:bücher,büchern;land:länder,ländern;wort:wörter,wörtern'
);

const NO_IRR = parseTable(
  'være:er,var,vært;ha:har,hadde,hatt;bli:blir,ble,blei,blitt;kunne:kan,kunne,kunnet;' +
  'ville:vil,ville,villet;skulle:skal,skulle,skullet;måtte:må,måtte,måttet;' +
  'gjøre:gjør,gjorde,gjort;gå:går,gikk,gått;komme:kommer,kom,kommet;se:ser,så,sett;' +
  'si:sier,sa,sagt;ta:tar,tok,tatt;gi:gir,ga,gav,gitt;få:får,fikk,fått;' +
  'vite:vet,veit,visste,visst;stå:står,sto,stod,stått;sitte:sitter,satt,sittet;' +
  'ligge:ligger,lå,ligget;finne:finner,fant,funnet;skrive:skriver,skrev,skrevet;' +
  'spise:spiser,spiste,spist;drikke:drikker,drakk,drukket;sove:sover,sov,sovet;' +
  'legge:legger,la,lagt;sette:setter,satte,satt;selge:selger,solgte,solgt;fortelle:forteller,fortalte,fortalt;' +
  'velge:velger,valgte,valgt;spørre:spør,spurte,spurt;forstå:forstår,forsto,forstod,forstått;' +
  'dra:drar,dro,drog,dratt;bære:bærer,bar,båret;løpe:løper,løp,løpt;hjelpe:hjelper,hjalp,hjulpet;' +
  'god:bedre,best,beste;dårlig:verre,verst,verste;stor:større,størst,største;liten:mindre,minst,minste,små;' +
  'mange:flere,flest,fleste;mye:mer,mest,meste;gammel:eldre,eldst,eldste;ung:yngre,yngst,yngste;' +
  'bok:bøker,bøkene;mann:menn,mennene;fot:føtter,føttene;hand:hender,hendene;hånd:hender,hendene;barn:barna'
);

const EN_KEEP_S = new Set([
  'this', 'his', 'its', 'us', 'yes', 'bus', 'gas', 'plus', 'thus', 'news', 'always', 'perhaps',
  'series', 'species', 'status', 'focus', 'campus', 'virus', 'bonus', 'minus', 'basis', 'crisis',
  'analysis', 'thesis', 'axis', 'chaos', 'lens', 'across', 'less', 'mess', 'dress', 'press',
  'glass', 'class', 'grass', 'pass', 'mass', 'boss', 'loss', 'cross', 'toss', 'miss', 'kiss',
]);
const EN_KEEP_ING = new Set([
  'thing', 'something', 'anything', 'nothing', 'everything', 'morning', 'evening', 'during',
  'spring', 'string', 'bring', 'ring', 'sing', 'king', 'wing', 'swing', 'sting', 'cling', 'fling',
  'ceiling', 'building', 'feeling', 'meaning', 'wedding', 'meeting', 'darling', 'sibling',
]);
const EN_KEEP_ED = new Set([
  'red', 'bed', 'fed', 'led', 'wed', 'shed', 'sled', 'fled', 'bled', 'bred', 'sped', 'need',
  'seed', 'feed', 'speed', 'weed', 'deed', 'reed', 'greed', 'creed', 'indeed', 'hundred', 'wicked', 'naked', 'sacred',
]);
const EN_SILENT_E_STEMS = new Set([
  'mak', 'tak', 'com', 'giv', 'hav', 'liv', 'lov', 'mov', 'us', 'hop', 'lik', 'nam', 'sav',
  'chang', 'creat', 'decid', 'writ', 'rid', 'hid', 'bit', 'wak', 'shak', 'freez', 'choos',
  'driv', 'ris', 'los', 'leav', 'becom', 'car', 'shar', 'star', 'prepar', 'compar', 'declar',
  'notic', 'practic', 'servic', 'offic', 'voic', 'choic', 'danc', 'glanc', 'chanc', 'balanc',
  'advanc', 'produc', 'reduc', 'introduc', 'believ', 'achiev', 'receiv', 'serv', 'observ',
  'deserv', 'reserv', 'preserv', 'solv', 'involv', 'evolv', 'improv', 'prov', 'remov', 'approv',
  'clos', 'caus', 'paus', 'refus', 'accus', 'amus', 'confus', 'excus', 'not', 'vot', 'quot',
  'complet', 'delet', 'compet', 'invit', 'excit', 'realis', 'realiz', 'organis', 'organiz',
  'recognis', 'recogniz', 'continu', 'argu', 'valu', 'issu', 'rescu', 'manag', 'damag', 'imag',
  'arrang', 'exchang', 'encourag', 'charg', 'larg', 'urg', 'judg', 'acknowledg', 'plac', 'fac',
  'rac', 'spac', 'trac', 'grac', 'embrac', 'replac', 'forc', 'sourc', 'smil', 'fil', 'pil',
  'strik', 'hik', 'bik', 'din', 'fin', 'lin', 'min', 'shin', 'defin', 'combin', 'imagin', 'examin',
  'determin', 'guid', 'prid', 'slid', 'wid', 'sid', 'provid', 'divid', 'includ', 'conclud', 'exclud',
  'persuad', 'trad', 'grad', 'fad', 'shad', 'invad', 'escap', 'shap', 'tap', 'wip', 'typ', 'hop',
  'cop', 'slop', 'scop', 'not', 'rat', 'dat', 'hat', 'lat', 'mat', 'stat', 'relat', 'deb', 'operat',
  'separat', 'celebrat', 'concentrat', 'demonstrat', 'communicat', 'educat', 'indicat', 'locat',
  'appreciat', 'associat', 'calculat', 'generat', 'hesitat', 'imitat', 'investig', 'motivat', 'participat',
]);

const FR_KEEP_S = new Set([
  'très', 'plus', 'dans', 'sans', 'sous', 'vers', 'chez', 'mais', 'alors', 'toujours', 'jamais',
  'fois', 'temps', 'pays', 'corps', 'cours', 'mois', 'voix', 'choix', 'prix', 'paix', 'nez', 'assez',
  'après', 'près', 'depuis', 'puis', 'travers', 'envers', 'exprès', 'progrès', 'succès', 'procès', 'accès',
]);

const NO_KEEP_END = new Set([
  'ikke', 'eller', 'etter', 'over', 'under', 'sommer', 'vinter', 'søster', 'vann', 'mann', 'kvinner',
  'hver', 'der', 'her', 'nær', 'før', 'for', 'mer', 'ser', 'gjør', 'blir', 'har', 'var', 'er',
]);

function needsSilentE(stem: string): boolean {
  if (EN_SILENT_E_STEMS.has(stem)) return true;
  if (stem.length < 3) return false;
  if (stem.endsWith('v') || stem.endsWith('c') || stem.endsWith('dg') || stem.endsWith('iz')) return true;
  if (/[^aeiou]at$/.test(stem) && stem.length >= 4) return true;
  if (/(?:[^aeiouy]l|[^aeioun]g|[^aeiou]ur|[^aeiou]ir)$/.test(stem) && stem.length >= 4) return true;
  return false;
}

function lemmatizeEn(w: string): string {
  const clean = w.replace(/'s$/, '');
  if (EN_IRR[clean]) return EN_IRR[clean];
  if (clean.length <= 3) return clean;
  if (clean.endsWith('ies') && clean.length > 4) return `${clean.slice(0, -3)}y`;
  if (/(?:sses|shes|ches|xes|zes)$/.test(clean) && clean.length > 4) return clean.slice(0, -2);
  if (clean.endsWith('s') && !clean.endsWith('ss') && !clean.endsWith('us') && !clean.endsWith('is') && !EN_KEEP_S.has(clean)) {
    const s = clean.slice(0, -1);
    return EN_IRR[s] ?? s;
  }
  if (clean.endsWith('ing') && clean.length > 5 && !EN_KEEP_ING.has(clean)) {
    const stem = clean.slice(0, -3);
    if (stem.endsWith('y') && stem.length === 2) return `${stem.slice(0, -1)}ie`;
    if (stem.length >= 3 && /([bcdfghjklmnpqrstvwxz])\1$/.test(stem) && !/(?:ll|ss|zz|ff)$/.test(stem)) {
      return stem.slice(0, -1);
    }
    if (needsSilentE(stem)) return `${stem}e`;
    return stem;
  }
  if (clean.endsWith('ied') && clean.length > 4) return `${clean.slice(0, -3)}y`;
  if (clean.endsWith('ed') && clean.length > 4 && !EN_KEEP_ED.has(clean)) {
    const stem = clean.slice(0, -2);
    if (stem.length >= 3 && /([bcdfghjklmnpqrstvwxz])\1$/.test(stem) && !/(?:ll|ss|zz|ff)$/.test(stem)) {
      return stem.slice(0, -1);
    }
    if (needsSilentE(stem)) return `${stem}e`;
    return stem;
  }
  if (clean.endsWith('iest') && clean.length > 5) return `${clean.slice(0, -4)}y`;
  if (clean.endsWith('ier') && clean.length > 4) return `${clean.slice(0, -3)}y`;
  return clean;
}

function lemmatizeEs(w: string): string {
  if (ES_IRR[w]) return ES_IRR[w];
  if (w.length <= 3) return w;
  if (w.endsWith('ando') && w.length > 5) return `${w.slice(0, -4)}ar`;
  if (w.endsWith('iendo') && w.length > 6) return `${w.slice(0, -5)}er`;
  if (w.endsWith('ábamos') && w.length > 7) return `${w.slice(0, -6)}ar`;
  if (/(?:aban|abas|aba)$/.test(w) && w.length > 5) return `${w.replace(/aban$|abas$|aba$/, '')}ar`;
  if (/(?:aron|aste)$/.test(w) && w.length > 5) return `${w.slice(0, -4)}ar`;
  if (w.endsWith('ieron') && w.length > 6) return `${w.slice(0, -5)}er`;
  if (w.endsWith('ces') && w.length > 4) return `${w.slice(0, -3)}z`;
  if (/(?:ciones|siones)$/.test(w) && w.length > 6) return `${w.slice(0, -4)}ón`;
  if (/(?:[bcdfghjklmnñpqrstvwxyz]es)$/.test(w) && w.length > 4 && !/(?:tes|des|les|res|nes|mes)$/.test(w)) {
    return w.slice(0, -2);
  }
  if (/(?:idades|istas|ismos|ores|oras)$/.test(w) && w.length > 5) {
    return w.endsWith('ores') ? w.slice(0, -2) : w.slice(0, -1);
  }
  if (w.endsWith('s') && w.length >= 4 && /[aeiouáéíóú]s$/.test(w) && !/(?:is|us)$/.test(w)) {
    return w.slice(0, -1);
  }
  return w;
}

function lemmatizeFr(w: string): string {
  const bare = FR_ELISION.test(w) ? w.replace(FR_ELISION, '') : w;
  if (FR_IRR[bare]) return FR_IRR[bare];
  if (bare.length <= 3) return bare;
  if (bare.endsWith('eaux') && bare.length > 4) return bare.slice(0, -1);
  if (bare.endsWith('aux') && bare.length > 4) return `${bare.slice(0, -3)}al`;
  if (bare.endsWith('aient') && bare.length > 6) return `${bare.slice(0, -5)}er`;
  if (/(?:ions|iez)$/.test(bare) && bare.length > 5) return `${bare.slice(0, -4)}er`;
  if (/(?:ées|ée|és)$/.test(bare) && bare.length > 4) return `${bare.replace(/ées$|ée$|és$/, '')}er`;
  if (bare.endsWith('s') && !FR_KEEP_S.has(bare) && !bare.endsWith('ss')) {
    const s = bare.slice(0, -1);
    return FR_IRR[s] ?? s;
  }
  if (bare.endsWith('x') && !FR_KEEP_S.has(bare) && bare.length > 4) {
    return bare.slice(0, -1);
  }
  return bare;
}

function lemmatizeDe(w: string): string {
  if (DE_IRR[w]) return DE_IRR[w];
  if (w.length <= 3) return w;
  if (w.startsWith('ge') && w.endsWith('t') && w.length >= 6) {
    const core = w.slice(2, -1);
    return core.endsWith('e') ? `${core}n` : `${core}en`;
  }
  if (/(?:test|ten|tet|te)$/.test(w) && w.length >= 6 && !/(?:seite|leute|heute|mitte|bitte|kette|hütte)$/.test(w)) {
    const core = w.replace(/test$|ten$|tet$|te$/, '');
    if (core.length >= 3) return `${core}en`;
  }
  if (w.endsWith('ern') && w.length > 5) return w.slice(0, -1);
  if (w.endsWith('nen') && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 5 && !/(?:alles|dieses|jedes)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && w.length > 5 && !/(?:aus|haus|maus|preis|kreis|eis|glas|gras|gas|bus|kurs|vers)$/.test(w)) {
    return w.slice(0, -1);
  }
  return w;
}

function lemmatizeNo(w: string): string {
  if (NO_IRR[w]) return NO_IRR[w];
  if (w.length <= 3 || NO_KEEP_END.has(w)) return w;
  if (/(?:ene|ane)$/.test(w) && w.length > 5) return w.slice(0, -3);
  if (/(?:ede|ete)$/.test(w) && w.length > 5) return `${w.slice(0, -2)}`;
  if (w.endsWith('er') && w.length > 4) {
    const base = w.slice(0, -2);
    return base.endsWith('e') ? base : `${base}e`;
  }
  if ((w.endsWith('en') || w.endsWith('et')) && w.length > 4) return w.slice(0, -2);
  return w;
}

function lemmatizeJa(word: string): string {
  const cleaned = word.normalize('NFKC').replace(EDGE_PUNCT, '').trim();
  if (!cleaned) return '';
  if (!jaReady()) return cleaned;
  try {
    const k = jaKey(cleaned).trim();
    return k || cleaned;
  } catch {
    return cleaned;
  }
}

/** Lemmatize a single word/token for `lang`. Safe & synchronous; degrades gracefully when `!jaReady()`. */
export function lemmatize(word: string, lang?: DictLang): string {
  if (!word) return '';
  if (lang === 'ja') return lemmatizeJa(word);
  const raw = word.trim().replace(/’/g, "'").replace(EDGE_PUNCT, '').toLowerCase();
  if (!raw) return '';
  if (lang) {
    const cached = yomitanCache.get(`${lang}\0${raw}`);
    if (cached) return cached;
    if (externalResolver) {
      try {
        const resolved = externalResolver(raw, lang);
        if (resolved) return resolved.trim().toLowerCase();
      } catch { /* fallback to built-in rules */ }
    }
  }
  switch (lang) {
    case 'en': return lemmatizeEn(raw);
    case 'es': return lemmatizeEs(raw);
    case 'fr': return lemmatizeFr(raw);
    case 'de': return lemmatizeDe(raw);
    case 'no': return lemmatizeNo(raw);
    default: return raw;
  }
}

const STOPWORDS: Record<DictLang, Set<string>> = {
  en: new Set([
    'a', 'an', 'the', 'and', 'or', 'but', 'if', 'in', 'on', 'at', 'to', 'of', 'for', 'by', 'with',
    'from', 'as', 'is', 'be', 'it', 'its', 'i', 'me', 'my', 'you', 'your', 'he', 'him', 'his',
    'she', 'her', 'we', 'us', 'our', 'they', 'them', 'their', 'this', 'that', 'these', 'those',
    'not', 'no', 'so', 'up', 'out', 'into', 'than', 'then', 'too', 'very', 'just', 'oh', 'uh', 'um', 'ah',
  ]),
  es: new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'a', 'al', 'en', 'y', 'o',
    'u', 'que', 'por', 'para', 'con', 'sin', 'su', 'sus', 'mi', 'mis', 'tu', 'tus', 'se', 'me',
    'te', 'le', 'les', 'lo', 'nos', 'os', 'yo', 'tú', 'él', 'ella', 'no', 'sí', 'es', 'ni', 'si',
  ]),
  fr: new Set([
    'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'd', 'au', 'aux', 'à', 'en', 'et', 'ou',
    'où', 'que', 'qui', 'quoi', 'ce', 'cet', 'cette', 'ces', 'je', 'tu', 'il', 'elle', 'on', 'nous',
    'vous', 'ils', 'elles', 'me', 'te', 'se', 'ne', 'pas', 'ni', 'si', 'par', 'pour', 'sur', 'dans', 'avec', 'sans',
  ]),
  de: new Set([
    'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'eines',
    'und', 'oder', 'aber', 'in', 'im', 'an', 'am', 'auf', 'zu', 'zum', 'zur', 'von', 'vom', 'mit',
    'für', 'aus', 'bei', 'nach', 'um', 'ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr', 'nicht', 'auch', 'so', 'als', 'wie',
  ]),
  no: new Set([
    'og', 'i', 'på', 'til', 'av', 'for', 'med', 'om', 'som', 'en', 'et', 'ei', 'det', 'den', 'de',
    'jeg', 'du', 'han', 'hun', 'vi', 'dere', 'seg', 'meg', 'deg', 'ikke', 'er', 'var', 'men', 'eller', 'så', 'at', 'å',
  ]),
  ja: new Set([
    'の', 'に', 'は', 'を', 'た', 'が', 'で', 'て', 'と', 'し', 'れ', 'さ', 'ある', 'いる', 'も',
    'する', 'から', 'な', 'こと', 'として', 'い', 'や', 'など', 'なっ', 'ない', 'この', 'ため',
    'その', 'あっ', 'よう', 'また', 'もの', 'という', 'あり', 'まで', 'られ', 'なる', 'へ', 'か',
    'だ', 'これ', 'によって', 'により', 'おり', 'より', 'による', 'ず', 'なり', 'られる', 'において',
    'ば', 'なかっ', 'なく', 'しかし', 'について', 'せ', 'だっ', 'その後', 'できる', 'それ', 'う',
    'ので', 'なお', 'のみ', 'でき', 'き', 'つ', 'における', 'および', 'いう', 'さらに', 'でも', 'ら',
    'たり', 'その他', 'に関する', 'たち', 'ます', 'ん', 'なら', 'に対して', '特に', 'せる', '及び',
    'これら', 'とき', 'では', 'にて', 'ほか', 'ながら', 'うち', 'そして', 'とともに', 'ただし',
    'かつて', 'それぞれ', 'または', 'お', 'ほど', 'ものの', 'に対する', 'ほとんど', 'と共に', 'といった',
    'です', 'とも', 'ところ', 'ここ', 'ね', 'よ', 'わ', 'ぞ', 'ぜ', 'な', 'まあ', 'えっと', 'あの',
  ]),
};

/** True if `lemma` is a pure number, too short, or a high-frequency grammatical stopword. */
export function isStopword(lemma: string, lang?: DictLang): boolean {
  if (!lemma || PURE_NUM.test(lemma)) return true;
  if (lang === 'ja') {
    if (lemma.length === 1 && /^[\p{Script=Hiragana}]$/u.test(lemma)) return true;
    return STOPWORDS.ja.has(lemma);
  }
  if (lemma.length <= 1) return true;
  return lang ? STOPWORDS[lang].has(lemma) : false;
}

export interface LemmatizeTokensOptions {
  includeStopwords?: boolean;
  unique?: boolean;
}

/** Extract lemmatized content-word tokens from `text`, filtering punctuation and stopwords by default. */
export function lemmatizeTokens(text: string, lang?: DictLang, opts?: LemmatizeTokensOptions): string[] {
  if (!text) return [];
  const keepStop = opts?.includeStopwords === true;
  const out: string[] = [];
  const seen = opts?.unique ? new Set<string>() : null;
  const push = (lemma: string) => {
    if (!lemma || (!keepStop && isStopword(lemma, lang))) return;
    if (seen) {
      if (seen.has(lemma)) return;
      seen.add(lemma);
    }
    out.push(lemma);
  };

  if (lang === 'ja') {
    if (jaReady()) {
      const morphs = jaMorphs(text);
      if (morphs) {
        const SKIP_POS = new Set(['助詞', '助動詞', '記号', 'フィラー']);
        for (let i = 0; i < morphs.length; i++) {
          const m = morphs[i];
          if (m.punct || SKIP_POS.has(m.pos)) continue;
          if (m.d1 === '非自立' || m.d1 === '接尾' || m.d1 === '代名詞' || m.d1 === '数') continue;
          const base = m.base || m.s;
          push(base);
        }
        return out;
      }
    }
    const parts = text.normalize('NFKC').match(JA_FALLBACK_RE);
    if (!parts) return [];
    for (const p of parts) push(p);
    return out;
  }

  const matches = text.match(WORD_RE);
  if (!matches) return [];
  for (const token of matches) {
    const lemma = lemmatize(token, lang);
    push(lemma);
  }
  return out;
}
