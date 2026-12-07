"""Provider-free report generation from completed runs. Never invokes models."""
import json
from pathlib import Path
HERE=Path(__file__).resolve().parent
data=json.loads((HERE/'results.json').read_text())
rows=[];total_in=total_cache=total_out=0
for c in data['calls']:
 u=c['usage'];audit=c['audit']
 if u:
  total_in+=u['input_tokens'];total_cache+=u['cached_input_tokens'];total_out+=u['output_tokens']
 checks=[a for a in audit if a['action']=='check']
 discover=[a for a in audit if a['action']=='discover']
 rows.append('| '+ ' | '.join(map(str,[c['case'],c['arm'],'Oui' if c['verification']['passed'] else 'Non',u['input_tokens'] if u else 'indisponible',u['cached_input_tokens'] if u else 'indisponible',u['output_tokens'] if u else 'indisponible',len(c['commands']),len(checks),sum(not a['fullSuite'] for a in checks),len(discover),sum(a['action']=='get-log' for a in audit),sum(a['returnedBytes'] for a in audit),c['seconds']]))+' |')
lines=['# Pilote combiné — résultats exploratoires','',
 '**Verdict : aucune validation du combo complet.** Les six corrections réussissent, mais aucun agent ne consulte `discover`, aucun ne demande de log et aucun n’utilise le ciblage de tests du helper. Les résultats portent donc sur le rendu compact et des parcours libres, pas sur la combinaison annoncée. Les dépôts ne contiennent que 788 à 1033 octets de code de production chacun : leur découpage en six modules ne les rend pas représentatifs d’une investigation dans une grande application. Il faut changer de corpus avant de dépenser davantage en répétitions sur ces cas.','',
 'Trois mini-dépôts synthétiques de six modules chacun ; une session par bras et tâche, sans répétitions. Ce lot compare une aide facultative au contexte, un résumé sans duplication et les logs à la demande. Les deux bras peuvent choisir des tests ciblés et doivent terminer par la suite complète. Les oracles de référence sont hors du contexte fourni aux agents.','',
 '| Cas | Bras | Validation indépendante | Entrée | Dont cache | Sortie | Commandes | Checks | Ciblés | Discover | Get-log | Octets helper retournés | Secondes |',
 '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',*rows,'',
 'Les octets helper incluent le contexte discover et les lectures get-log, mais pas les autres lectures de fichiers, prompts ou enveloppes CLI. Les compteurs de tokens couvrent toutes les requêtes internes du tour CLI. Cache inclus dans entrée, raisonnement inclus dans sortie. Les contrôles locaux indépendants ne sont pas des appels modèle.','',
 '## Comparaisons par tâche','']
for name in ['invoice','tenant','notification']:
 pair={c['arm']:c for c in data['calls'] if c['case']==name}
 if len(pair)<2:lines.append(f'- {name} : paire incomplète.');continue
 a,b=pair['normal'],pair['assisted']
 if not all(c['usage'] and c['verification']['passed'] for c in (a,b)):
  lines.append(f'- {name} : comparaison économique non validée (échec, consommation absente ou correction non vérifiée).');continue
 x=sum(a['usage'][k] for k in ['input_tokens','output_tokens']);y=sum(b['usage'][k] for k in ['input_tokens','output_tokens'])
 lines.append(f'- {name} : entrée + sortie {x:,} habituel contre {y:,} assisté ; écart observé {(y/x-1)*100:+.1f} %. Ce n’est pas une estimation causale ou généralisable.')
lines += ['', '## Lecture des trajectoires','',
 'La variante assistée notifications effectue des vérifications supplémentaires sur les collisions de clés, les destinataires et les erreurs transport avant la suite finale. Son surcoût ne prouve donc pas une dégradation du renderer : il inclut davantage de validation. La variante habituelle facturation effectue une recherche de fichiers AGENTS.md dans le parent, contrairement à sa paire ; les parcours de lecture ne sont pas identiques. Les six patchs correspondent aux corrections métier de référence.',
 '', 'Les tests `check` consignés sont tous complets. Les contrôles ponctuels écrits directement par un agent figurent dans les traces de commandes, sans être comptés comme checks du helper. La découverte locale prévalidée consomme 2433 à 2986 octets de contexte si utilisée, soit davantage que le code de production entier sur ces fixtures. Ne pas forcer son usage uniquement pour afficher un test du combo.',
 '', '## Consommation des sessions expérimentales','',f'{len(data["calls"])} appels tentés ; {total_in:,} tokens d’entrée rapportés, dont {total_cache:,} en cache et {total_in-total_cache:,} hors cache ; {total_out:,} tokens de sortie. Somme entrée + sortie : {total_in+total_out:,}. Les appels sans usage ne sont pas évalués à zéro : inspecter les traces. Ces compteurs excluent la préparation et la review par le superviseur et Sol, ainsi que les pilotes antérieurs.', '', '## Limites','',
 '- Les dépôts et bugs sont construits pour l’expérience, petits et déterministes ; aucune preuve concernant les grands dépôts ou un seuil de contexte.',
 '- Ordre alterné mais fixe, cache non contrôlé, un essai par paire. Les chemins d’exploration et le nombre d’appels varient.',
 '- Le contexte ciblé est facultatif : comparer les usages effectivement observés, pas seulement le nom du bras. Les tests ciblés ne sont pas sélectionnés automatiquement.',
 '- Adaptateur shell expérimental : ne mesure pas le MCP natif, ni une intégration RepoTwin utilisable sur des candidats édités.',
 '- Le combo ne dispose pas d’ablations : aucun gain ne peut être attribué séparément au sélecteur, au résumé ou aux tests ciblés.',
 '- Aucune conversion en prix facturé ou durée de forfait. Une consommation plus basse sur une paire ne justifie pas de promesse commerciale.', '',
 '## Artefacts','', 'Voir PROTOCOL.md, REVIEW-CRITERIA.md, manifest.json, results.json, preflight/, fixtures/ et runs/. Chaque run conserve prompt, trace CLI, logs/rendus, patch, sources finales et résultats indépendants. `python3 summarize.py` ne fait aucun appel IA. Les scripts de préparation/exécution refusent de remplacer un lot existant.','']
(HERE/'REPORT.md').write_text('\n'.join(lines))
print('\n'.join(lines))
