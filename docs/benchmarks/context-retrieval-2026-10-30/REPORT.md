# Sélection de contexte guidée par un échec — prototype local

## Résultat

Le sélecteur expérimental `select-context.mjs` utilise la sortie Jest réelle : il repère les tests en échec, les imports locaux, les emplacements de pile associés, des propriétés de l'assertion et des appels aux symboles concernés. Il renvoie des extraits limités, avec chemins et lignes. Il ne reçoit pas les patchs historiques ni de liste codée en dur des fichiers à choisir.

Sur les deux bugs précédents, le nouveau sélecteur retrouve les deux fichiers modifiés du cas badges (service et route), puis le fichier modifié du cas email. L'ancien sélecteur retrouvait seulement la route pour le premier cas et aucun fichier modifié pour le second.

| Cas | Contexte lexical précédent* | Nouveau contexte JSON | Écart de taille | Fichiers modifiés présents : ancien → nouveau |
|---|---:|---:|---:|---:|
| Badges non lus | 8 537 octets | 2 750 octets | −67,8 % | 1/2 → 2/2 |
| Préférence email | 8 208 octets | 4 916 octets | −40,1 % | 0/1 → 1/1 |

*Comparaison des objets de contexte JSON seuls, formatés avec indentation et UTF-8, en excluant la réponse de test et l'enveloppe d'outil. Pas une mesure de tokens fournisseur ; les volumes et temps varient légèrement entre exécutions.

Un troisième bug historique `d323ae98` (lien email pour une demande invitée) a été exécuté localement : son test historique échoue avant la correction, et le prototype retrouve le fichier de service et un extrait où apparaît la construction du lien. Le sélecteur a été affiné après inspection de ce cas : il ne constitue **pas** un échantillon à l'aveugle et ne démontre aucune généralisation. Dans ce troisième correctif, d'autres changements concernent la route ; leur pertinence n'est pas entièrement évaluée par ce simple comptage.

Sans test échoué reconnaissable, le sélecteur retourne une sélection vide plutôt que prétendre avoir identifié une cause. Le résultat est une suggestion et ne remplace pas les lectures complémentaires.

## Limites et suite

- Aucun appel IA n'a été exécuté pour cette phase ; aucun nouveau pourcentage d'économie de tokens ou de forfait n'est établi.
- Le parseur suppose pour l'instant une sortie Jest lisible en anglais, des imports relatifs JavaScript et les répertoires `src/` et `__tests__/`. D'autres runners, TypeScript, monorepos, chemins non standards et gros diagnostics demandent d'autres essais.
- La taille est comptée en octets UTF-8, pas en tokens ; elle n'inclut ni les demandes de détails supplémentaires ni les autres appels. Le budget de 3500 octets couvre les extraits de code uniquement ; l'objet complet contient aussi des métadonnées.
- Les noms de fichiers présents ne garantissent pas que tous les extraits montrent la correction à apporter. Les appels multiples et les échecs non structurés doivent être mesurés. Le sélecteur peut manquer un appelant, renvoyer des fichiers inutiles ou choisir le mauvais bloc.
- Des extraits du code partent vers l'agent. Le prototype exclut les chemins hors `src/` et `__tests__/` et les liens sortant de la racine, mais il ne détecte pas tous les secrets présents dans du code source : ne pas considérer ce prototype comme une protection complète.
- Le code est un banc expérimental, non intégré au MCP ou au produit RepoTwin ; il faut contrôler la pertinence et les effets sur des tâches réelles avant intégration.

Les prochains essais utiles sont de fixer le prototype et de le comparer avec l'ancien sur des bugs historiques distincts, en mesurant qualité, tokens, temps, cache et lectures à la demande. Prévoir aussi une comparaison « résumé seul » pour savoir si la sélection apporte quelque chose.

## Reproduction et traces

Les résultats JSON et l'échec Jest du troisième cas sont conservés dans ce dossier. Les emplacements des captures historiques sont dans les manifestes des deux rapports précédents. Exemple :

```sh
node select-context.mjs /chemin/du/backend /chemin/sortie-jest.txt
```

La commande lit les fichiers sources locaux et la sortie de test, sans appeler de modèle. `holdout.json` conserve le chemin temporaire de la troisième copie ; il peut expirer. Les sources de référence restent dans l'historique Git de NiceHub Services.
