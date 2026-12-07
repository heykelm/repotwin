# Pilote combiné — résultats exploratoires

**Verdict : aucune validation du combo complet.** Les six corrections réussissent, mais aucun agent ne consulte `discover`, aucun ne demande de log et aucun n’utilise le ciblage de tests du helper. Les résultats portent donc sur le rendu compact et des parcours libres, pas sur la combinaison annoncée. Les dépôts ne contiennent que 788 à 1033 octets de code de production chacun : leur découpage en six modules ne les rend pas représentatifs d’une investigation dans une grande application. Il faut changer de corpus avant de dépenser davantage en répétitions sur ces cas.

Trois mini-dépôts synthétiques de six modules chacun ; une session par bras et tâche, sans répétitions. Ce lot compare une aide facultative au contexte, un résumé sans duplication et les logs à la demande. Les deux bras peuvent choisir des tests ciblés et doivent terminer par la suite complète. Les oracles de référence sont hors du contexte fourni aux agents.

| Cas | Bras | Validation indépendante | Entrée | Dont cache | Sortie | Commandes | Checks | Ciblés | Discover | Get-log | Octets helper retournés | Secondes |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| invoice | normal | Oui | 81070 | 71808 | 607 | 5 | 2 | 0 | 0 | 0 | 2516 | 18.138 |
| invoice | assisted | Oui | 64849 | 62208 | 542 | 5 | 2 | 0 | 0 | 0 | 1671 | 20.414 |
| tenant | assisted | Oui | 80607 | 75392 | 599 | 6 | 2 | 0 | 0 | 0 | 1673 | 21.41 |
| tenant | normal | Oui | 80951 | 75520 | 569 | 5 | 2 | 0 | 0 | 0 | 2596 | 21.287 |
| notification | normal | Oui | 64653 | 59648 | 557 | 5 | 2 | 0 | 0 | 0 | 2285 | 34.072 |
| notification | assisted | Oui | 80588 | 71936 | 876 | 6 | 2 | 0 | 0 | 0 | 1585 | 27.112 |

Les octets helper incluent le contexte discover et les lectures get-log, mais pas les autres lectures de fichiers, prompts ou enveloppes CLI. Les compteurs de tokens couvrent toutes les requêtes internes du tour CLI. Cache inclus dans entrée, raisonnement inclus dans sortie. Les contrôles locaux indépendants ne sont pas des appels modèle.

## Comparaisons par tâche

- invoice : entrée + sortie 81,677 habituel contre 65,391 assisté ; écart observé -19.9 %. Ce n’est pas une estimation causale ou généralisable.
- tenant : entrée + sortie 81,520 habituel contre 81,206 assisté ; écart observé -0.4 %. Ce n’est pas une estimation causale ou généralisable.
- notification : entrée + sortie 65,210 habituel contre 81,464 assisté ; écart observé +24.9 %. Ce n’est pas une estimation causale ou généralisable.

## Lecture des trajectoires

La variante assistée notifications effectue des vérifications supplémentaires sur les collisions de clés, les destinataires et les erreurs transport avant la suite finale. Son surcoût ne prouve donc pas une dégradation du renderer : il inclut davantage de validation. La variante habituelle facturation effectue une recherche de fichiers AGENTS.md dans le parent, contrairement à sa paire ; les parcours de lecture ne sont pas identiques. Les six patchs correspondent aux corrections métier de référence.

Les tests `check` consignés sont tous complets. Les contrôles ponctuels écrits directement par un agent figurent dans les traces de commandes, sans être comptés comme checks du helper. La découverte locale prévalidée consomme 2433 à 2986 octets de contexte si utilisée, soit davantage que le code de production entier sur ces fixtures. Ne pas forcer son usage uniquement pour afficher un test du combo.

## Consommation des sessions expérimentales

6 appels tentés ; 452,718 tokens d’entrée rapportés, dont 416,512 en cache et 36,206 hors cache ; 3,750 tokens de sortie. Somme entrée + sortie : 456,468. Les appels sans usage ne sont pas évalués à zéro : inspecter les traces. Ces compteurs excluent la préparation et la review par le superviseur et Sol, ainsi que les pilotes antérieurs.

## Limites

- Les dépôts et bugs sont construits pour l’expérience, petits et déterministes ; aucune preuve concernant les grands dépôts ou un seuil de contexte.
- Ordre alterné mais fixe, cache non contrôlé, un essai par paire. Les chemins d’exploration et le nombre d’appels varient.
- Le contexte ciblé est facultatif : comparer les usages effectivement observés, pas seulement le nom du bras. Les tests ciblés ne sont pas sélectionnés automatiquement.
- Adaptateur shell expérimental : ne mesure pas le MCP natif, ni une intégration RepoTwin utilisable sur des candidats édités.
- Le combo ne dispose pas d’ablations : aucun gain ne peut être attribué séparément au sélecteur, au résumé ou aux tests ciblés.
- Aucune conversion en prix facturé ou durée de forfait. Une consommation plus basse sur une paire ne justifie pas de promesse commerciale.

## Artefacts

Voir PROTOCOL.md, REVIEW-CRITERIA.md, manifest.json, results.json, preflight/, fixtures/ et runs/. Chaque run conserve prompt, trace CLI, logs/rendus, patch, sources finales et résultats indépendants. `python3 summarize.py` ne fait aucun appel IA. Les scripts de préparation/exécution refusent de remplacer un lot existant.
